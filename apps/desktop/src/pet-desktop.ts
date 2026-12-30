import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ipcMain, Notification, screen, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type {
  PetDesktopBounds, PetDesktopEvent, PetDesktopMessage,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { assertDesktopSender } from './ipc.ts'
import { convertPhysicalRectToDip, createPetWindow, petDisplayLayout } from './pet-window.ts'
import { readNativeWindowHandle } from './pet-window-win32.ts'
import {
  PET_IPC, runDesktopTeardown,
  type DesktopPetHudMessage, type PetCoDriveHudEvent,
} from './pet-ipc.ts'
export { PET_IPC } from './pet-ipc.ts'
import {
  bool, bounds, hasControlCharacter, numInRange, object, opt, pickDefined, positive,
  sanitizeWorkText, text, validateCursorGazeMessage, validateHome,
} from './pet-ipc-validators.ts'
import { clearPetActivationTimer, createPetAssetServer, registerPetAppearanceIpc } from './pet-desktop-assets.ts'
import {
  createPetCommandHandlers, createPetReportHandlers, handlePetNotice,
  handlePetRendererInput, handlePetRendererMove, type PetLease, type ReadyWaiter,
} from './pet-desktop-ipc.ts'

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
  /** Lock live desktop pet windows into passive click-through/non-focusing mode while Skydive is active. */
  setSkydivePassive(passive: boolean): void
  /** Exclude or restore live desktop pet windows from OS screen capture while Skydive is active. */
  setCaptureExcluded(excluded: boolean): void
  /** Re-sync live desktop pet hit-testing, pointer polling, and topmost state after OS unlock/resume. */
  reconcileAfterResume(): void
  /** Recover live transparent desktop pet windows after a Chromium GPU process crash/restart. */
  handleGpuProcessGone(): void
}

const UUID_V4 = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const PET_UNRESPONSIVE_GRACE_MS = 8_000

function computeCoDriveGaze(
  lease: PetLease,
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

  const leases = new Map<string, PetLease>()
  const renderers = new Map<IpcMainInvokeEvent['sender'], PetLease>()
  const latestGenerations = new Map<string, number>()
  let ownerClaimMode = false
  let ownerToken: string | undefined
  let ownerEpoch: string | undefined
  let pendingRevokedOwnerToken: string | undefined
  let ownerNavigating = false
  let observedOwner: BrowserWindow | undefined
  let releaseOwnerWatch: (() => void) | undefined
  let disposed = false
  const installed: string[] = []
  let nativeReminder: { requestId: string; cancel(): void } | undefined
  const nativeReminderSeen = new Map<string, number>()
  let lastReportedVisible = false
  let skydivePassive = false
  let captureExcluded = false

  const liveLeases = (): PetLease[] => [...leases.values()].filter(
    lease => !lease.handle.window.isDestroyed() && !lease.owner.isDestroyed(),
  )
  const isVisible = (): boolean => !disposed && liveLeases().some(
    lease => lease.panicHidden !== true && lease.handle.window.isVisible(),
  )
  const syncVisibilityChange = (): void => {
    const next = isVisible()
    if (next === lastReportedVisible) return
    lastReportedVisible = next
    if (disposed) return
    try { options.onVisibilityChange?.() } catch (error: unknown) { console.warn('pet: visibility change callback failed', error instanceof Error ? error.name : typeof error) }
  }
  const notify = (lease: PetLease, event: PetDesktopEvent): void => {
    if (options.primary() !== lease.owner || lease.owner.isDestroyed() || lease.owner.webContents.isDestroyed()) return
    const tagged = lease.tagged ? { ...event, petId: lease.petId } : event
    lease.owner.webContents.send(PET_IPC.event, lease.ownerToken === undefined ? tagged : { ...tagged, ownerToken: lease.ownerToken })
  }
  const send = (lease: PetLease, message: PetDesktopMessage | DesktopPetHudMessage): void => {
    if (leases.get(lease.petId) !== lease || lease.handle.window.isDestroyed()
      || lease.handle.window.webContents.isDestroyed()) throw new Error('pet window closed')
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
  const commitLayoutAndNotify = (lease: PetLease): void => {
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
  const syncLeasePrimarySide = (lease: PetLease): void => {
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
  let primarySideSyncTimer: ReturnType<typeof setTimeout> | undefined
  const clearPrimarySideSyncTimer = (): void => {
    if (primarySideSyncTimer === undefined) return
    clearTimeout(primarySideSyncTimer)
    primarySideSyncTimer = undefined
  }
  const scheduleSyncAllPrimarySides = (): void => {
    if (disposed || primarySideSyncTimer !== undefined) return
    primarySideSyncTimer = setTimeout(() => {
      primarySideSyncTimer = undefined
      if (!disposed) syncAllPrimarySides()
    }, 16)
  }
  const isLeaseGazeSuppressed = (lease: PetLease): boolean => Boolean(lease.sleeping || lease.softSleeping || lease.companionSleeping)
  const syncLeaseGazeSuppressed = (lease: PetLease): void => { lease.handle.setGazeSuppressed?.(isLeaseGazeSuppressed(lease)) }

  const settle = (lease: PetLease, error?: Error): void => {
    for (const waiter of lease.waiters) {
      clearTimeout(waiter.timer)
      if (error) waiter.reject(error)
      else waiter.resolve()
    }
    lease.waiters.clear()
  }
  const clearCandidateState = (lease: PetLease, ackReason?: string): void => {
    clearPetActivationTimer(lease)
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
  const resetLeaseChannel = (lease: PetLease, reason: string): void => {
    settle(lease, new Error(reason))
    if (lease.transfer) clearTimeout(lease.transfer.timer)
    lease.transfer?.cached.clear()
    lease.transfer = undefined
    clearCandidateState(lease, reason)
    lease.activationRequested = false
    lease.active = undefined
    lease.command = undefined
    lease.lastPrimarySide = undefined
    lease.menuOpen = false
    lease.sleeping = false
    lease.softSleeping = false
    lease.companionSleeping = false
    lease.panicHidden = false
    syncLeaseGazeSuppressed(lease)
    lease.readyAnnounced = false
    lease.commands.clear()
    lease.todoRequests.clear()
    lease.todoSeen.clear()
    lease.reminderPending.clear()
    lease.reminderSeen.clear()
  }
  const close = (lease: PetLease): void => {
    if (leases.get(lease.petId) !== lease) return
    leases.delete(lease.petId)
    if (leases.size === 0) clearPrimarySideSyncTimer()
    renderers.delete(lease.petContents)
    lease.unbind()
    resetLeaseChannel(lease, 'pet window closed')
    lease.handle.dispose()
    syncVisibilityChange()
    try { notify(lease, { type: 'closed', generation: lease.generation }) } catch (error) { console.warn('pet: owner close notification failed', error instanceof Error ? error.name : typeof error) }
  }
  const sendOwnerRevoked = (target: BrowserWindow | undefined, revokedToken: string | undefined): void => {
    if (revokedToken === undefined || target === undefined || target.isDestroyed() || target.webContents.isDestroyed()) return
    runDesktopTeardown('pet-owner-revoked-send', () => {
      target.webContents.send(PET_IPC.ownerRevoked, { ownerToken: revokedToken })
    })
  }
  const revokeOwner = (notifyPreload = false): void => {
    const previousOwnerToken = ownerToken
    clearPrimarySideSyncTimer()
    nativeReminder?.cancel()
    nativeReminderSeen.clear()
    ownerToken = undefined
    ownerEpoch = undefined
    for (const lease of [...leases.values()]) close(lease)
    latestGenerations.clear()
    if (notifyPreload && previousOwnerToken !== undefined) {
      pendingRevokedOwnerToken = previousOwnerToken
      sendOwnerRevoked(observedOwner, previousOwnerToken)
    }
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
        const mainFrame: Electron.WebFrameMain | null = ownerContents.isDestroyed() ? null : ownerContents.mainFrame
        const current = mainFrame === null ? null : URL.parse(mainFrame.url)
        if (current && destination && !destination.username && !destination.password
          && current.protocol === destination.protocol && current.host === destination.host) return
      }
      ownerNavigating = true; revokeOwner(true)
    }
    const finishNavigation = (resendRevoked: boolean): void => {
      ownerNavigating = false
      if (resendRevoked && pendingRevokedOwnerToken !== undefined && ownerToken === undefined) {
        sendOwnerRevoked(owner, pendingRevokedOwnerToken)
      }
      pendingRevokedOwnerToken = undefined
    }
    const loaded = (): void => { finishNavigation(false) }
    const stoppedOrFailed = (): void => { finishNavigation(true) }
    const loadFailed = (_e: Electron.Event, _c: number, _d: string, _u: string, isMainFrame: boolean): void => {
      if (isMainFrame) stoppedOrFailed()
    }
    const gone = (): void => { revokeOwner(); releaseOwnerWatch?.() }
    ownerContents.on('did-start-navigation', navigation)
    ownerContents.on('did-finish-load', loaded)
    ownerContents.on('did-fail-load', loadFailed)
    ownerContents.on('did-stop-loading', stoppedOrFailed)
    ownerContents.on('destroyed', gone)
    ownerContents.on('render-process-gone', gone)
    owner.on('moved', scheduleSyncAllPrimarySides)
    owner.on('resized', scheduleSyncAllPrimarySides)
    owner.on('closed', gone)
    releaseOwnerWatch = () => {
      clearPrimarySideSyncTimer()
      safeUnbind('pet-watch-owner-contents-unbind', !owner.isDestroyed() && !ownerContents.isDestroyed(), () => {
        ownerContents.removeListener('did-start-navigation', navigation)
        ownerContents.removeListener('did-finish-load', loaded)
        ownerContents.removeListener('did-fail-load', loadFailed)
        ownerContents.removeListener('did-stop-loading', stoppedOrFailed)
        ownerContents.removeListener('destroyed', gone)
        ownerContents.removeListener('render-process-gone', gone)
      })
      safeUnbind('pet-watch-owner-unbind', !owner.isDestroyed(), () => {
        owner.removeListener('moved', scheduleSyncAllPrimarySides)
        owner.removeListener('resized', scheduleSyncAllPrimarySides)
        owner.removeListener('closed', gone)
      })
      if (observedOwner === owner) observedOwner = undefined
      releaseOwnerWatch = undefined
    }
  }
  const ready = (lease: PetLease): void => {
    if (leases.get(lease.petId) !== lease || !lease.loaded || !lease.rendererReady) return
    settle(lease)
    if (!lease.readyAnnounced) { lease.readyAnnounced = true; notify(lease, { type: 'ready', generation: lease.generation }) }
    if (skydivePassive) {
      runDesktopTeardown('pet-ready-skydive-passive', () => {
        send(lease, { type: 'skydive-passive', generation: lease.generation, passive: true })
      })
    }
  }
  const rendererIdentity = (lease: PetLease) => (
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
  const requireRenderer = (event: IpcMainInvokeEvent): PetLease => {
    const lease = renderers.get(event.sender)
    if (disposed || !lease || leases.get(lease.petId) !== lease || options.primary() !== lease.owner || lease.owner.isDestroyed()
      || lease.handle.window.isDestroyed() || event.sender !== lease.handle.window.webContents
      || event.senderFrame !== lease.handle.window.webContents.mainFrame) throw new Error('pet rejected renderer sender or frame')
    assertDesktopSender(event, ['pet'])
    if (event.senderFrame.url !== 'dsh-app://pet/index.html') throw new Error('pet rejected renderer document')
    return lease
  }
  const checkGeneration = (lease: PetLease, value: unknown): void => {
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
  const ownerLease = (value: unknown, requestedGeneration: unknown, requestedOwner?: unknown): PetLease => {
    requireOwnerToken(requestedOwner)
    const lease = leases.get(ownerPetId(value))
    if (lease === undefined) throw new Error('pet window closed')
    checkGeneration(lease, requestedGeneration)
    if (value !== undefined) lease.tagged = true
    return lease
  }
  const waitReady = (lease: PetLease): Promise<void> => {
    if (lease.loaded && lease.rendererReady) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve, reject,
        timer: setTimeout(() => { lease.waiters.delete(waiter); reject(new Error('pet renderer readiness timeout')) }, options.readyTimeoutMs),
      }
      lease.waiters.add(waiter)
    })
  }
  const broadcastHud = (tag: string, deliver: (lease: PetLease) => void): boolean => {
    if (disposed) return false
    const active = liveLeases().filter(lease => lease.loaded && lease.rendererReady)
    if (active.length === 0) return false
    let delivered = false
    for (const lease of active) runDesktopTeardown(tag, () => { deliver(lease); delivered = true })
    return delivered
  }

  const commandHandlers = createPetCommandHandlers({ syncLeaseGazeSuppressed, syncVisibilityChange })
  const reportHandlers = createPetReportHandlers({ notify, syncLeasePrimarySide, syncLeaseGazeSuppressed })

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
    clearPrimarySideSyncTimer()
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
      revokeOwner(); pendingRevokedOwnerToken = undefined; ownerClaimMode = true; ownerToken = next; ownerEpoch = randomUUID()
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
          current.menuOpen = false
          current.handle.setWindowSupervisor?.(false); current.handle.setPanicHidden?.(false)
          current.handle.setFullscreenSuppressed(false); current.handle.setLockScreen(false)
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
          onDragCancel: () => {
            const activeLease = leases.get(petId)
            if (!activeLease || !activeLease.loaded || activeLease.handle.window.isDestroyed()) return
            runDesktopTeardown('pet-drag-cancel', () => {
              send(activeLease, { type: 'drag-cancel', generation: activeLease.generation })
            })
          },
          onCursorGaze: (gaze: { nx: number; ny: number }) => {
            const activeLease = leases.get(petId)
            if (!activeLease?.active || !activeLease.loaded || !activeLease.rendererReady
              || isLeaseGazeSuppressed(activeLease) || activeLease.handle.window.isDestroyed()) return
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
        let unresponsiveTimer: ReturnType<typeof setTimeout> | undefined
        const clearUnresponsiveTimer = (): void => {
          if (unresponsiveTimer === undefined) return
          clearTimeout(unresponsiveTimer)
          unresponsiveTimer = undefined
        }
        const onUnresponsive = (): void => {
          if (disposed || leases.get(petId) !== lease || unresponsiveTimer !== undefined) return
          unresponsiveTimer = setTimeout(() => {
            unresponsiveTimer = undefined
            if (disposed || leases.get(petId) !== lease) return
            console.warn(`pet: renderer unresponsive for ${String(PET_UNRESPONSIVE_GRACE_MS)}ms; closing pet window (${petId})`)
            close(lease)
          }, PET_UNRESPONSIVE_GRACE_MS)
          ;(unresponsiveTimer as { unref?: () => void }).unref?.()
        }
        const onResponsive = (): void => { clearUnresponsiveTimer() }
        const appliedBounds = handle.getLayout().bounds
        const lease: PetLease = {
          petId, ownerToken, ownerEpoch, tagged: input.petId !== undefined, handle, petContents, owner,
          ownerContents, generation: nextGeneration, loaded: false, rendererReady: false, readyAnnounced: false,
          waiters: new Set(), candidateAssets: new Map(), candidateAssetsGeneration: 0,
          candidateDelivered: false, candidatePrepared: false, activationRequested: false,
          commands: new Map(), todoRequests: new Map(), todoSeen: new Set(), reminderPending: new Map(), reminderSeen: new Set(),
          configuredBounds: { ...requested, x: appliedBounds.x, y: appliedBounds.y },
          normalBounds: { ...appliedBounds },
          ...pickDefined({ home, sizePercent }),
          unbind: () => {
            clearUnresponsiveTimer()
            safeUnbind('pet-window-unbind', !handle.window.isDestroyed(), () => {
              handle.window.removeListener('closed', onClosed)
              handle.window.removeListener('show', onVisibility)
              handle.window.removeListener('hide', onVisibility)
              handle.window.removeListener('unresponsive', onUnresponsive)
              handle.window.removeListener('responsive', onResponsive)
            })
            safeUnbind('pet-contents-unbind', !handle.window.isDestroyed() && !petContents.isDestroyed(), () => {
              petContents.removeListener('render-process-gone', onClosed)
              petContents.removeListener('preload-error', onClosed)
              petContents.removeListener('unresponsive', onUnresponsive)
              petContents.removeListener('responsive', onResponsive)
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
        handle.window.on('unresponsive', onUnresponsive)
        handle.window.on('responsive', onResponsive)
        petContents.on('render-process-gone', onClosed)
        petContents.on('preload-error', onClosed)
        petContents.on('unresponsive', onUnresponsive)
        petContents.on('responsive', onResponsive)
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
      handlePetNotice(input, lease, { send, rendererIdentity })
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

    registerPetAppearanceIpc({
      options, leases, isDisposed: () => disposed, register, requirePrimary,
      ownerLease, waitReady, send, clearCandidateState,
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
      handlePetRendererInput(requireRenderer(event), payload, checkGeneration)
    })

    register(PET_IPC.rendererMove, (event, payload) => (
      handlePetRendererMove(requireRenderer(event), payload, checkGeneration, { send, commitLayoutAndNotify, syncLeasePrimarySide })
    ))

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

  const serveAsset = createPetAssetServer({ options, leases, isDisposed: () => disposed })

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
    reconcileAfterResume(): void {
      if (disposed) return
      for (const lease of liveLeases()) {
        runDesktopTeardown('pet-resume-reconcile', () => { lease.handle.reconcileAfterResume?.() })
      }
      syncVisibilityChange()
    },
    handleGpuProcessGone(): void {
      if (disposed) return
      for (const lease of [...leases.values()]) {
        if (lease.handle.window.isDestroyed() || lease.petContents.isDestroyed()) {
          close(lease)
          continue
        }
        runDesktopTeardown('pet-gpu-recover', () => {
          lease.handle.reconcileAfterResume?.()
          const contents: Partial<Pick<Electron.WebContents, 'invalidate'>> = lease.petContents
          if (typeof contents.invalidate === 'function') contents.invalidate()
          if (lease.loaded && lease.rendererReady) {
            send(lease, { type: 'layout', generation: lease.generation, layout: lease.handle.getLayout() })
          }
        })
      }
      syncVisibilityChange()
    },
    dispose() {
      if (disposed) return
      disposed = true; skydivePassive = false; captureExcluded = false
      nativeReminder?.cancel(); nativeReminderSeen.clear(); cleanupCore()
      ownerToken = undefined; ownerEpoch = undefined; pendingRevokedOwnerToken = undefined; latestGenerations.clear()
    },
  }
}
