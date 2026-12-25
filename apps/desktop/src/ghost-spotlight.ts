/**
 * Click-through Ghost Spotlight overlay window (`dsh-app://pet/spotlight.html`) with
 * Win32 `WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` enforcement via `loadWin32Koffi()`,
 * mixed-DPI multi-monitor bounding box placement via `convertPhysicalRectToDip`, pure-coordinate
 * bullseye + click ripple + dry-run preview rendering, and Host `ObservationUiRemote` CoDrive bridge.
 */
import { randomUUID } from 'node:crypto'
import { screen, type Rectangle } from 'electron'
import WebSocket, { type RawData } from 'ws'
import {
  parseRemoteStreamServerMessage,
  REMOTE_STREAM_MUX_PATH,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import {
  runDesktopTeardown,
  type PetCoDriveHudEvent,
} from './pet-ipc.ts'
import {
  buildPointTargetRect,
  parseCoDriveFrame, parseHostRpcEnvelopeValue, parseSettingsCornerFailSafe,
  toCoDrivePausedHudText, toHostCoDriveInterruptReason,
  type CoDriveControlState,
} from './ghost-spotlight-protocol.ts'
import { isPlainRecord } from './record-guard.ts'
import {
  createGhostSpotlight,
  type GhostSpotlightHandle,
  type GhostSpotlightOptions,
} from './ghost-spotlight-window.ts'
import type { WmInputInterruptEvent, WmInputLeaseHandle } from './wm-input-lease.ts'
import type { Takeover } from './skydive-protocol.ts'

export * from './ghost-spotlight-protocol.ts'
export {
  createGhostSpotlight,
  type GhostSpotlightHandle,
  type GhostSpotlightOptions,
}
export {
  GWL_EXSTYLE,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TRANSPARENT,
  applySpotlightWin32Styles,
  computeSpotlightDipBounds,
  computeSpotlightPhysicalBounds,
  type SpotlightWebContentsLike,
  type SpotlightWindowLike,
} from './ghost-spotlight-win32.ts'

export interface CoDrivePetBridgeTarget {
  isVisible(): boolean
  publishCoDrive(event: PetCoDriveHudEvent): boolean
}

export interface CoDriveMuxSocket {
  readonly readyState?: number
  send(data: string): void
  close(): void
  on(event: 'open' | 'close', listener: () => void): this
  on(event: 'message', listener: (data: RawData) => void): this
  on(event: 'error', listener: (error: Error) => void): this
}

export interface ObservationCoDriveBridgeOptions {
  readonly onTakeoverChange?: (status: Takeover) => void
  readonly onControlStateChange?: (state: CoDriveControlState) => void
  readonly spotlight: GhostSpotlightHandle
  readonly wmInputLease: WmInputLeaseHandle
  readonly pet: CoDrivePetBridgeTarget
  readonly createSocket?: (url: string, cookie: string) => CoDriveMuxSocket
  readonly fetchFn?: (input: string, init?: RequestInit) => Promise<Response>
  readonly reconnectDelayMs?: number
}

export interface ObservationCoDriveBridge {
  connect(hostUrl: string, hostCookie: string): void
  disconnect(): void
  handleWmInputInterrupt(event: WmInputInterruptEvent): void
  dispose(): void
}

/** Whether the desktop pet overlay should stay click-through (passive) for the current Skydive state. */
export function shouldPetBeSkydivePassive(controlState: CoDriveControlState | undefined): boolean {
  return controlState === 'executing'
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/**
 * Bridge Host `ObservationUiRemote` (`watchCoDrive`, `watchSettings`, `interruptCoDrive`)
 * into Electron's Ghost Spotlight, `WM_INPUT` hardware lease, and Pet HUD.
 */
export function createObservationCoDriveBridge(options: ObservationCoDriveBridgeOptions): ObservationCoDriveBridge {
  const { spotlight, wmInputLease, pet } = options
  const createSocket = options.createSocket ?? ((url, cookie) => new WebSocket(url, { headers: { cookie } }))
  const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
  const reconnectDelayMs = options.reconnectDelayMs ?? 500

  const screenMod: unknown = screen
  let cachedDisplayBounds: Rectangle[] | undefined
  const invalidateDisplayBounds = (): void => { cachedDisplayBounds = undefined }
  let detachDisplayListeners: (() => void) | undefined
  if (
    typeof screenMod === 'object'
    && screenMod !== null
    && typeof Reflect.get(screenMod, 'getAllDisplays') === 'function'
    && typeof Reflect.get(screenMod, 'getCursorScreenPoint') === 'function'
  ) {
    if (typeof Reflect.get(screenMod, 'on') === 'function' && typeof Reflect.get(screenMod, 'removeListener') === 'function') {
      screen.on('display-added', invalidateDisplayBounds)
      screen.on('display-removed', invalidateDisplayBounds)
      screen.on('display-metrics-changed', invalidateDisplayBounds)
      detachDisplayListeners = () => {
        screen.removeListener('display-added', invalidateDisplayBounds)
        screen.removeListener('display-removed', invalidateDisplayBounds)
        screen.removeListener('display-metrics-changed', invalidateDisplayBounds)
      }
    }
    wmInputLease.configureFailSafe?.({
      virtualScreenBounds: () => (cachedDisplayBounds ??= screen.getAllDisplays().map(display => display.bounds)),
      getCursorPos: () => screen.getCursorScreenPoint(),
    })
  }

  let disposed = false
  let connectedHostUrl: string | undefined
  let connectedCookie: string | undefined
  let socket: CoDriveMuxSocket | undefined
  let socketOpen = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAttempts = 0
  interface PendingInterrupt {
    readonly sessionId: string
    readonly reason: 'wm_input' | 'esc' | 'panic'
    readonly takeoverId: string | undefined
    readonly requestId: string
    readonly hudText: string
    readonly localReleaseStatus: 'released' | 'skipped' | 'failed'
    readonly abort: AbortController
    readonly unavailable?: true
    timer?: ReturnType<typeof setTimeout>
    fallbackStarted?: boolean
    confirmed?: boolean
  }
  const pendingWsInterrupts = new Map<string, PendingInterrupt>()
  let lastNotifiedControlState: CoDriveControlState | undefined
  const notifyControlState = (next: CoDriveControlState): void => {
    if (lastNotifiedControlState === next) return
    lastNotifiedControlState = next
    options.onControlStateChange?.(next)
  }
  interface CoDriveLeaseState {
    readonly attempt: number
    readonly sessionId: string
    readonly takeoverId: string
    phase: 'arming' | 'paused' | 'watching'
    confirmed: boolean
    spotlightActive: boolean
    dryRunPreviewActive: boolean
  }
  let leaseAttemptSeq = 0
  let activeLease: CoDriveLeaseState | undefined
  let latestInterrupt: PendingInterrupt | undefined
  const hasUnconfirmedInterrupt = (): boolean => latestInterrupt !== undefined && !latestInterrupt.confirmed
  const clearLease = (): void => { leaseAttemptSeq += 1; activeLease = undefined }
  const isConfirmedLease = (sessionId: string, takeoverId: string): boolean =>
    activeLease !== undefined && activeLease.confirmed && activeLease.sessionId === sessionId && activeLease.takeoverId === takeoverId

  const isMuxSocketOpen = (): boolean =>
    socket !== undefined && socketOpen && (socket.readyState === undefined || socket.readyState === WebSocket.OPEN)
  const clearReconnectTimer = (): void => { if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined } }

  const invokeHostRpc = async (
    method: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (connectedHostUrl === undefined || connectedCookie === undefined) return undefined
    const origin = new URL(connectedHostUrl).origin
    const rpcId = randomUUID()
    const response = await fetchFn(new URL(`/api/${method}`, origin).href, {
      method: 'POST',
      ...(signal ? { signal } : {}),
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        cookie: connectedCookie,
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args },
      }),
    })
    if (!response.ok) return undefined
    const envelope: unknown = await response.json()
    return parseHostRpcEnvelopeValue(envelope, rpcId)
  }

  const interruptInput = (p: PendingInterrupt) => ({
    sessionId: p.sessionId, reason: p.reason,
    ...(p.takeoverId ? { takeoverId: p.takeoverId, requestId: p.requestId } : {}),
  })

  const finishInterrupt = (streamId: string, receipt?: unknown): void => {
    const pending = pendingWsInterrupts.get(streamId)
    if (!pending) return
    pendingWsInterrupts.delete(streamId)
    clearTimeout(pending.timer)
    pending.abort.abort()
    if (disposed || latestInterrupt !== pending) return
    const confirmed = isPlainRecord(receipt) && receipt.interrupted === true
      && (!pending.takeoverId || (receipt.takeoverId === pending.takeoverId && receipt.requestId === pending.requestId))
      && (receipt.releasedModifiers === true || (receipt.modifierStatus === 'not_needed' && pending.localReleaseStatus !== 'failed'))
    if (confirmed) pending.confirmed = true
    if ((confirmed || pending.reason === 'panic') && activeLease !== undefined && activeLease.takeoverId === pending.takeoverId && activeLease.sessionId === pending.sessionId) {
      clearLease()
    }
    options.onTakeoverChange?.(pending.unavailable ? 'unavailable' : (confirmed ? 'idle' : 'unconfirmed'))
    const hudText = confirmed ? pending.hudText : '未确认停止，请按停止键并检查键鼠。'
    spotlight.pause(hudText)
    pet.publishCoDrive({ active: false, sessionId: pending.sessionId, phase: 'paused', reason: pending.reason, hudText })
  }

  // The same lease and request ID travel over both transports. A late reply cannot
  // overwrite a newer task, and a delayed retry cannot stop that newer task.
  const fallbackInterrupt = (streamId: string): void => {
    const pending = pendingWsInterrupts.get(streamId)
    if (!pending || pending.fallbackStarted) return
    pending.fallbackStarted = true
    clearTimeout(pending.timer)
    pending.timer = setTimeout(() => { finishInterrupt(streamId) }, 2500)
    pending.timer.unref()
    void invokeHostRpc('avenloObservation/interruptCoDrive', { input: interruptInput(pending) }, pending.abort.signal)
      .then((result) => { finishInterrupt(streamId, result) }, () => { finishInterrupt(streamId) })
  }

  const requestInterrupt = (event: WmInputInterruptEvent, preserveUnavailable = false): void => {
    const hostReason = toHostCoDriveInterruptReason(event.reason)
    if (disposed || (hostReason !== 'panic' && activeLease && event.sessionId !== activeLease.sessionId)) return
    const pending: PendingInterrupt = {
      sessionId: event.sessionId, takeoverId: activeLease?.takeoverId, requestId: randomUUID(), abort: new AbortController(),
      reason: hostReason, hudText: toCoDrivePausedHudText(event.reason),
      localReleaseStatus: event.localReleaseStatus ?? (event.releasedModifiers ? 'released' : 'failed'),
      ...(preserveUnavailable ? { unavailable: true } : {}),
    }
    latestInterrupt = pending
    const streamId = `interrupt:${pending.requestId}`
    if (pendingWsInterrupts.size >= 32) {
      const oldest = pendingWsInterrupts.keys().next().value
      if (oldest) finishInterrupt(oldest)
    }
    pendingWsInterrupts.set(streamId, pending)
    options.onTakeoverChange?.(preserveUnavailable ? 'unavailable' : 'stopping')
    const hudText = '正在接管，等待停止确认…'
    spotlight.pause(hudText)
    pet.publishCoDrive({ active: false, sessionId: event.sessionId, phase: 'paused', reason: event.reason, hudText })
    if (!isMuxSocketOpen() || !socket) {
      fallbackInterrupt(streamId)
      return
    }
    pending.timer = setTimeout(() => { fallbackInterrupt(streamId) }, 350)
    pending.timer.unref()
    try {
      socket.send(JSON.stringify({
        type: 'open', streamId, endpoint: 'avenloObservation/coDriveInterruptStream',
        payload: { args: { input: interruptInput(pending) } },
      }))
    } catch {
      fallbackInterrupt(streamId)
    }
  }

  const armTakeover = (sessionId: string, takeoverId: string, active: boolean): boolean => {
    if (hasUnconfirmedInterrupt() && latestInterrupt?.sessionId === sessionId) return false
    if (activeLease?.sessionId === sessionId && activeLease.takeoverId === takeoverId) {
      const wasActive = activeLease.spotlightActive
      activeLease.spotlightActive = active
      if (active) activeLease.dryRunPreviewActive = false
      if (!active) {
        activeLease.phase = 'paused'
        if (!latestInterrupt) {
          wmInputLease.pauseLease?.()
          if (wasActive) options.onTakeoverChange?.('idle')
        }
        return true
      }
      if (!wasActive || !wmInputLease.isActive()) {
        const resumed = wmInputLease.startLease(sessionId)
        if (!resumed) return false
      }
      if (activeLease.confirmed) activeLease.phase = 'watching'
      return true
    }
    if (spotlight.isVisible()) spotlight.hide()
    wmInputLease.stopLease()
    const lease: CoDriveLeaseState = {
      attempt: ++leaseAttemptSeq, sessionId, takeoverId,
      phase: active ? 'arming' : 'paused', confirmed: false, spotlightActive: active, dryRunPreviewActive: false,
    }
    activeLease = lease
    latestInterrupt = undefined
    const unavailable = () => {
      if (disposed || activeLease !== lease || latestInterrupt) return
      wmInputLease.releaseModifiers()
      wmInputLease.stopLease()
      activeLease = undefined
      options.onTakeoverChange?.('unavailable')
    }
    if (!wmInputLease.startLease(sessionId)) { unavailable(); return false }
    if (!active) wmInputLease.pauseLease?.()
    void invokeHostRpc('avenloObservation/confirmCoDriveLease', {
      input: { sessionId, takeoverId },
    }, AbortSignal.timeout(2000)).then((ack) => {
      if (disposed || activeLease !== lease || latestInterrupt) return
      if (!isPlainRecord(ack) || ack.armed !== true) { unavailable(); return }
      lease.confirmed = true
      if (lease.spotlightActive) {
        lease.phase = 'watching'
        options.onTakeoverChange?.('watching')
      }
    }, unavailable)
    return true
  }

  const handleCoDriveFrame = (raw: unknown): void => {
    const frame = parseCoDriveFrame(raw)
    if (frame === null) return
    if (frame.controlState !== undefined) notifyControlState(frame.controlState)
    else if (!frame.active && lastNotifiedControlState === 'executing'
      && (frame.reason === 'panic' || frame.reason === 'disabled' || frame.reason === 'turn_end')) notifyControlState('idle')

    const isDryRunPreview = frame.phase === 'spotlight'
      && ((frame.mode === 'dry_run' && !frame.ripple) || frame.annotation !== undefined)
    const isNonTakeoverFrame = frame.active && (frame.phase === 'background' || isDryRunPreview)
    if (!frame.active && frame.reason === 'speculation_aborted') {
      const canHideDryRun = activeLease === undefined || !activeLease.spotlightActive || activeLease.dryRunPreviewActive
      if (activeLease !== undefined) activeLease.dryRunPreviewActive = false
      if (canHideDryRun) {
        spotlight.hide(frame.sessionId || undefined)
        if (frame.sessionId.length > 0 && !activeLease?.spotlightActive) {
          pet.publishCoDrive({ active: false, sessionId: frame.sessionId, phase: 'paused' })
        }
      }
      return
    }
    let leaseArmedByTakeover: boolean | undefined
    if (!isNonTakeoverFrame && frame.takeoverId && frame.sessionId && (frame.active || frame.reason === undefined)) {
      const spotlightActive = frame.active && frame.phase === 'spotlight' && !isDryRunPreview
      leaseArmedByTakeover = armTakeover(frame.sessionId, frame.takeoverId, spotlightActive)
      if (latestInterrupt) return
      if (!frame.active) {
        spotlight.hide(frame.reason === undefined ? frame.sessionId : undefined)
        pet.publishCoDrive({ active: false, sessionId: frame.sessionId, phase: 'paused' })
        return
      }
    } else if (!isNonTakeoverFrame) {
      clearLease()
      if (frame.active) {
        if (hasUnconfirmedInterrupt() && (frame.sessionId.length === 0 || latestInterrupt?.sessionId === frame.sessionId)) return
        latestInterrupt = undefined
      }
    }
    if (frame.active && frame.phase === 'spotlight') {
      if (hasUnconfirmedInterrupt()) return
      if (isDryRunPreview && (frame.targetRect !== undefined || frame.point !== undefined)) {
        if (activeLease !== undefined && (frame.sessionId.length === 0 || activeLease.sessionId === frame.sessionId)) {
          activeLease.dryRunPreviewActive = true
        }
        spotlight.show({
          ...(frame.targetRect === undefined ? {} : { rect: frame.targetRect }),
          ...(frame.point === undefined ? {} : { point: frame.point }),
          ...(frame.label === undefined ? {} : { label: frame.label }),
          phase: 'spotlight',
          mode: 'dry_run',
          ripple: frame.ripple,
          ...(frame.annotation === undefined ? {} : { annotation: frame.annotation }),
        })
        if (frame.annotation === undefined) {
          const gazeRect = frame.targetRect ?? (frame.point !== undefined ? buildPointTargetRect(frame.point) : undefined)
          pet.publishCoDrive({
            active: true,
            sessionId: frame.sessionId,
            phase: 'spotlight',
            ...(gazeRect === undefined ? {} : { targetRect: gazeRect }),
            ...(frame.label === undefined ? {} : { label: frame.label }),
          })
        }
        return
      }
      const armed = leaseArmedByTakeover !== undefined
        ? leaseArmedByTakeover
        : (frame.sessionId.length > 0 && wmInputLease.startLease(frame.sessionId))
      if (!armed) options.onTakeoverChange?.('unavailable')
      else if (frame.takeoverId !== undefined && isConfirmedLease(frame.sessionId, frame.takeoverId)) {
        options.onTakeoverChange?.('watching')
      }
      const windowsPointer = process.platform === 'win32' && frame.mode === 'live'
        && frame.requireConfirmedPointer === true
      if (windowsPointer && frame.pointerConfirmed && armed && frame.point) {
        spotlight.show({
          confirmedPointerSession: frame.sessionId, point: frame.point,
          phase: 'spotlight', mode: 'live', ripple: frame.ripple,
        })
      } else if (windowsPointer) {
        // The first frame precedes authorization and dispatch. Warm up without indicating a hit.
        spotlight.hide()
        if (armed && (frame.targetRect || frame.point)) spotlight.prepare?.()
      } else if (frame.targetRect !== undefined || frame.point !== undefined) {
        spotlight.show({
          ...(frame.targetRect === undefined ? {} : { rect: frame.targetRect }),
          ...(frame.point === undefined ? {} : { point: frame.point }),
          ...(frame.label === undefined ? {} : { label: frame.label }),
          phase: 'spotlight',
          mode: frame.mode,
          ripple: frame.ripple,
        })
      } else {
        spotlight.hide()
      }
      const gazeRect = frame.targetRect ?? (frame.point !== undefined ? buildPointTargetRect(frame.point) : undefined)
      pet.publishCoDrive({
        active: true,
        sessionId: frame.sessionId,
        phase: 'spotlight',
        ...(gazeRect === undefined ? {} : { targetRect: gazeRect }),
        ...(frame.label === undefined ? {} : { label: frame.label }),
      })
      return
    }

    if (frame.active && frame.phase === 'background') {
      wmInputLease.stopLease()
      clearLease()
      if (hasUnconfirmedInterrupt()) return
      options.onTakeoverChange?.('background')
      spotlight.hide()
      pet.publishCoDrive({
        active: true,
        sessionId: frame.sessionId,
        phase: 'background',
        ...(frame.targetRect === undefined ? {} : { targetRect: frame.targetRect }),
        ...(frame.label === undefined ? {} : { label: frame.label }),
      })
      return
    }

    const terminalPause = frame.sessionId.length === 0
      || frame.reason === 'panic' || frame.reason === 'disabled' || frame.reason === 'turn_end' || frame.reason === 'double_escape' || frame.reason === 'corner_slam'
    if (!terminalPause && wmInputLease.pauseLease !== undefined) wmInputLease.pauseLease()
    else wmInputLease.stopLease()
    if (!latestInterrupt) options.onTakeoverChange?.('idle')
    spotlight.hide()
    if (latestInterrupt) return
    const interruptedByUser = frame.reason === 'wm_input'
      || frame.reason === 'esc'
      || frame.reason === 'human_input'
      || frame.reason === 'escape'
      || frame.reason === 'double_escape'
      || frame.reason === 'corner_slam'
    pet.publishCoDrive({
      active: false,
      sessionId: frame.sessionId,
      phase: 'paused',
      ...(frame.reason === undefined ? {} : { reason: frame.reason }),
      ...(interruptedByUser ? { hudText: toCoDrivePausedHudText(frame.reason) } : {}),
    })
  }

  const teardownSocket = (): void => {
    if (spotlight.isVisible()) spotlight.hide()
    clearReconnectTimer()
    socketOpen = false
    if (lastNotifiedControlState === 'executing') notifyControlState('idle')
    for (const streamId of [...pendingWsInterrupts.keys()]) finishInterrupt(streamId)
    latestInterrupt = undefined
    wmInputLease.stopLease()
    clearLease()
    const current = socket
    socket = undefined
    if (current !== undefined) {
      runDesktopTeardown('spotlight-ws-close', () => {
        current.close()
      })
    }
  }

  const openMuxSocket = (): void => {
    if (disposed || connectedHostUrl === undefined || connectedCookie === undefined) return
    clearReconnectTimer()
    const origin = new URL(connectedHostUrl).origin
    const wsUrl = `${origin.replace(/^http/u, 'ws')}${REMOTE_STREAM_MUX_PATH}`
    const ws = createSocket(wsUrl, connectedCookie)
    socket = ws
    socketOpen = ws.readyState === WebSocket.OPEN

    ws.on('open', () => {
      if (socket !== ws || disposed) return
      socketOpen = true
      reconnectAttempts = 0
      ws.send(JSON.stringify({
        type: 'open',
        streamId: 'codrive',
        endpoint: 'avenloObservation/watchCoDrive',
        payload: { args: {} },
      }))
      ws.send(JSON.stringify({
        type: 'open',
        streamId: 'settings',
        endpoint: 'avenloObservation/watchSettings',
        payload: { args: {} },
      }))
    })

    ws.on('message', (rawData) => {
      if (socket !== ws || disposed) return
      let frame: ReturnType<typeof parseRemoteStreamServerMessage>
      try {
        frame = parseRemoteStreamServerMessage(rawDataToUtf8(rawData))
      } catch {
        return
      }
      if (frame.streamId.startsWith('interrupt:')) {
        if (frame.type === 'item') finishInterrupt(frame.streamId, frame.value)
        else fallbackInterrupt(frame.streamId)
        return
      }
      if (frame.type === 'error' || frame.type === 'end') {
        if (frame.streamId === 'codrive') {
          // An ended cursor stream cannot keep a visible marker or an input lease alive.
          scheduleReconnect()
          runDesktopTeardown('spotlight-stream-close', () => { ws.close() })
        }
        return
      }
      if (frame.streamId === 'codrive') {
        handleCoDriveFrame(frame.value)
        return
      }
      if (frame.streamId === 'settings') {
        const cornerFailSafe = parseSettingsCornerFailSafe(frame.value)
        if (cornerFailSafe !== undefined) wmInputLease.configureFailSafe?.({ cornerFailSafe })
      }
    })

    const scheduleReconnect = (): void => {
      if (socket !== ws || disposed || connectedHostUrl === undefined || reconnectTimer !== undefined) return
      spotlight.hide()
      socket = undefined
      socketOpen = false
      if (lastNotifiedControlState === 'executing') notifyControlState('paused')
      const hasTakeover = activeLease !== undefined && !latestInterrupt
      if (hasTakeover) wmInputLease.releaseModifiers()
      wmInputLease.stopLease()
      clearLease()
      for (const streamId of pendingWsInterrupts.keys()) fallbackInterrupt(streamId)
      const maxDelay = Math.max(reconnectDelayMs, 30_000)
      const baseDelay = Math.min(maxDelay, reconnectDelayMs * 2 ** reconnectAttempts)
      reconnectAttempts = Math.min(reconnectAttempts + 1, 10)
      const delayMs = Math.round(baseDelay * (0.8 + Math.random() * 0.4))
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        openMuxSocket()
      }, delayMs)
      reconnectTimer.unref()
    }

    ws.on('error', scheduleReconnect)
    ws.on('close', scheduleReconnect)
  }

  return {
    connect(hostUrl: string, hostCookie: string): void {
      if (disposed) return
      const hadLease = activeLease !== undefined
      teardownSocket()
      if (hadLease) options.onTakeoverChange?.('idle')
      reconnectAttempts = 0
      connectedHostUrl = hostUrl
      connectedCookie = hostCookie
      openMuxSocket()
    },

    disconnect(): void {
      reconnectAttempts = 0
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      options.onTakeoverChange?.('idle')
      spotlight.hide()
    },

    handleWmInputInterrupt: requestInterrupt,

    dispose(): void {
      if (disposed) return
      disposed = true
      detachDisplayListeners?.()
      detachDisplayListeners = undefined
      cachedDisplayBounds = undefined
      connectedHostUrl = undefined
      connectedCookie = undefined
      teardownSocket()
      wmInputLease.dispose()
      spotlight.dispose()
    },
  }
}
