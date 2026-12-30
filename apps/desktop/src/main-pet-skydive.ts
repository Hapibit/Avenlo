/** Companion pet, Skydive overlay, Ghost Spotlight, WM input lease, and voice hotkey wiring for Electron main. */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { BrowserWindow, ipcMain, net, type IpcMainInvokeEvent } from 'electron'
import {
  createGhostSpotlight,
  createObservationCoDriveBridge,
  shouldPetBeSkydivePassive,
  type ObservationCoDriveBridge,
} from './ghost-spotlight.ts'
import {
  resolveDesktopCompanionEnabled,
  syncPetWindowsLocale,
  type DesktopCompanionSlotAvailability,
  type DesktopPetLocaleId,
} from './ipc.ts'
import { createVoiceHotkeyController } from './main-helpers.ts'
import { installDesktopPet, PET_IPC, type DesktopPetBroker } from './pet-desktop.ts'
import { SKYDIVE_IPC } from './skydive-protocol.ts'
import { installSkydiveWindow, type SkydiveDesktop } from './skydive-window.ts'
import { createWmInputLease } from './wm-input-lease.ts'

/** Dependencies required to wire desktop companion pet and Skydive services in main. */
export interface MainCompanionServicesOptions {
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly assertProductSender: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly isSkydiveBlocked: () => boolean
  readonly petLocale: () => DesktopPetLocaleId
  readonly onBackgroundWorkActiveChange: (active: boolean) => void
  readonly onPetVisibilityChange: () => void
  /** Explicit toggle for mounting optional companion/pet/Skydive desktop surfaces. Defaults to env policy. */
  readonly enabled?: boolean
  /** Optional environment override evaluated when `enabled` is omitted. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional HTTP fetch implementation for probing Host `avenloObservation` availability. */
  readonly probeFetch?: (input: string, init?: RequestInit) => Promise<Response>
}

/** Handles for companion desktop surfaces owned by the Electron main process. */
export interface MainCompanionServices {
  /** Whether optional companion/pet/Skydive desktop surfaces are mounted in this shell. */
  readonly available: boolean
  readonly skydive: SkydiveDesktop
  readonly voiceHotkey: ReturnType<typeof createVoiceHotkeyController>
  readonly pet: DesktopPetBroker
  readonly coDriveBridge: ObservationCoDriveBridge
  readonly isBackgroundWorkActive: () => boolean
  readonly syncPetLocales: () => void
  /** Connect the Co-Drive bridge only when the running Host exposes `avenloObservation/getSettings`. */
  readonly connectIfHostSupportsObservation: (hostUrl: string, hostCookie: string) => Promise<boolean>
  /** Cancel any in-flight Host extension probe and disconnect the Co-Drive bridge. */
  readonly disconnectObservation: () => void
  readonly dispose: () => void
}

const OBSERVATION_PROBE_TIMEOUT_MS = 3_000

function isValidObservationProbeEnvelope(body: unknown, rpcId: string): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false
  const rec = body as Record<string, unknown>
  if (rec.type !== 'server-response' || rec.rpcId !== rpcId) return false
  const result = rec.result
  return typeof result === 'object' && result !== null && !Array.isArray(result)
    && (result as Record<string, unknown>).ok === true
}

/**
 * Probe whether the running Desktop Host mounted `avenloObservation` before opening Co-Drive sockets.
 * Returns `false` safely on missing extension (404 / RPC error), timeout, or network failure.
 */
export async function probeHostObservationExtension(
  hostUrl: string,
  hostCookie: string,
  fetchFn: (input: string, init?: RequestInit) => Promise<Response> = (input, init) => net.fetch(input, init),
  signal?: AbortSignal,
): Promise<boolean> {
  let endpoint: string
  try {
    endpoint = new URL('/api/avenloObservation/getSettings', new URL(hostUrl).origin).href
  } catch {
    return false
  }
  const rpcId = randomUUID()
  const timeout = AbortSignal.timeout(OBSERVATION_PROBE_TIMEOUT_MS)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: combined,
      headers: { 'content-type': 'application/json', cookie: hostCookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method: 'avenloObservation/getSettings', payload: { args: {} } }),
    })
    if (!response.ok) return false
    const envelope: unknown = await response.json()
    return isValidObservationProbeEnvelope(envelope, rpcId)
  } catch {
    return false
  }
}

function createDisabledMainCompanionServices(options: MainCompanionServicesOptions): MainCompanionServices {
  const registeredChannels: string[] = []
  let disposed = false
  const unavailable: DesktopCompanionSlotAvailability = { available: false }
  const registerFallback = (channel: string, handler: (event: IpcMainInvokeEvent) => unknown): void => {
    ipcMain.handle(channel, (event) => {
      options.assertProductSender(event)
      return handler(event)
    })
    registeredChannels.push(channel)
  }

  registerFallback(SKYDIVE_IPC.sync, () => ({ available: false, shortcut: false }))
  registerFallback(SKYDIVE_IPC.ready, () => undefined)
  registerFallback(SKYDIVE_IPC.input, () => false)
  registerFallback(PET_IPC.claimOwner, () => ({ available: false, granted: false }))
  registerFallback(PET_IPC.open, () => unavailable)
  registerFallback(PET_IPC.hide, () => unavailable)
  registerFallback(PET_IPC.preview, () => unavailable)
  registerFallback(PET_IPC.presentBegin, () => unavailable)
  registerFallback(PET_IPC.presentAsset, () => unavailable)
  registerFallback(PET_IPC.presentFinish, () => unavailable)
  registerFallback(PET_IPC.presentAbort, () => undefined)
  registerFallback(PET_IPC.activate, () => unavailable)
  registerFallback(PET_IPC.discard, () => undefined)
  registerFallback(PET_IPC.command, () => unavailable)
  registerFallback(PET_IPC.notice, () => unavailable)
  registerFallback(PET_IPC.reminderAttention, () => ({ available: false, shown: false }))
  registerFallback(PET_IPC.setVoiceHotkey, () => unavailable)
  registerFallback(PET_IPC.focusMainWindow, () => undefined)

  const skydive: SkydiveDesktop = {
    isActive: () => false,
    pointer: () => {},
    takeover: () => {},
    setControlState: () => {},
    suspend: () => {},
    dispose: () => {},
  }
  const voiceHotkey: ReturnType<typeof createVoiceHotkeyController> = {
    apply: () => {},
    unregister: () => {},
  }
  const pet: DesktopPetBroker = {
    dispose: () => {},
    serveAsset: () => new Response(null, { status: 404 }),
    triggerGlobalVoiceToggle: () => false,
    isVisible: () => false,
    toggleVisibility: () => false,
    publishCoDrive: () => false,
    setSkydivePassive: () => {},
    setCaptureExcluded: () => {},
    reconcileAfterResume: () => {},
    handleGpuProcessGone: () => {},
  }
  const coDriveBridge: ObservationCoDriveBridge = {
    connect: () => {},
    disconnect: () => {},
    handleWmInputInterrupt: () => {},
    dispose: () => {},
  }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const channel of registeredChannels.splice(0)) {
      ipcMain.removeHandler(channel)
    }
  }
  return {
    available: false,
    skydive,
    voiceHotkey,
    pet,
    coDriveBridge,
    isBackgroundWorkActive: () => false,
    syncPetLocales: () => {},
    connectIfHostSupportsObservation: () => Promise.resolve(false),
    disconnectObservation: () => {},
    dispose,
  }
}

/** Install Skydive, desktop pet, voice hotkey, Ghost Spotlight, WM input lease, and observation Co-Drive bridge. */
export function installMainCompanionServices(options: MainCompanionServicesOptions): MainCompanionServices {
  const enabled = options.enabled ?? resolveDesktopCompanionEnabled(options.env)
  if (!enabled) return createDisabledMainCompanionServices(options)

  const petRef: { current?: DesktopPetBroker } = {}
  const coDriveBridgeRef: { current?: ObservationCoDriveBridge } = {}
  let disposed = false
  let observationProbeAbort: AbortController | undefined
  let skydiveActive = false
  let lastControlState: 'off' | 'idle' | 'executing' | 'paused' | 'revoked' | undefined

  const isBackgroundWorkActive = (): boolean => skydiveActive || (petRef.current?.isVisible() ?? false)
  const syncBackgroundWorkActive = (): void => { options.onBackgroundWorkActiveChange(isBackgroundWorkActive()) }
  const syncPetLocales = (): void => {
    syncPetWindowsLocale(BrowserWindow.getAllWindows(), PET_IPC.message, options.petLocale())
  }
  const syncPetSkydiveState = (): void => {
    const passive = skydiveActive && shouldPetBeSkydivePassive(lastControlState)
    petRef.current?.setSkydivePassive(passive)
    petRef.current?.setCaptureExcluded(skydiveActive || passive)
  }

  const skydive = installSkydiveWindow({
    primary: options.getMainWindow,
    assertProductSender: (event) => { options.assertProductSender(event) },
    blocked: options.isSkydiveBlocked,
    locale: options.petLocale,
    preload: fileURLToPath(new URL('./preload-skydive.cjs', import.meta.url)),
    onActiveChange: (active) => {
      skydiveActive = active
      syncBackgroundWorkActive()
      if (!active) lastControlState = undefined
      syncPetSkydiveState()
    },
  })
  const voiceHotkey = createVoiceHotkeyController(() => { pet.triggerGlobalVoiceToggle() })
  const spotlight = createGhostSpotlight({ onPointerChange: (sessionId) => { skydive.pointer(sessionId) } })
  const wmInputLease = createWmInputLease({
    onInterrupt: (event) => { coDriveBridgeRef.current?.handleWmInputInterrupt(event) },
    mouseDeadzonePx: 16,
  })
  const pet = installDesktopPet({
    primary: options.getMainWindow,
    preloadPath: fileURLToPath(new URL('./preload-pet.cjs', import.meta.url)),
    readyTimeoutMs: 10000,
    maxAssetBytes: 32 * 1024 * 1024,
    maxTotalAssetBytes: 128 * 1024 * 1024,
    onSetVoiceHotkey: (hotkey) => { voiceHotkey.apply(hotkey) },
    onVisibilityChange: () => {
      syncBackgroundWorkActive()
      options.onPetVisibilityChange()
    },
  })
  petRef.current = pet
  const coDriveBridge = createObservationCoDriveBridge({
    spotlight,
    wmInputLease,
    pet,
    fetchFn: (input, init) => net.fetch(input, init),
    onTakeoverChange: (status) => { skydive.takeover(status) },
    onControlStateChange: (state) => {
      lastControlState = state
      skydive.setControlState(state)
      syncPetSkydiveState()
    },
  })
  coDriveBridgeRef.current = coDriveBridge

  const disconnectObservation = (): void => {
    observationProbeAbort?.abort()
    observationProbeAbort = undefined
    coDriveBridge.disconnect()
  }

  const connectIfHostSupportsObservation = async (hostUrl: string, hostCookie: string): Promise<boolean> => {
    if (disposed) return false
    observationProbeAbort?.abort()
    const probe = new AbortController()
    observationProbeAbort = probe
    const supported = await probeHostObservationExtension(hostUrl, hostCookie, options.probeFetch, probe.signal)
    if (probe.signal.aborted || observationProbeAbort !== probe) return false
    observationProbeAbort = undefined
    if (!supported) return false
    coDriveBridge.connect(hostUrl, hostCookie)
    return true
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    observationProbeAbort?.abort()
    observationProbeAbort = undefined
    skydive.dispose()
    voiceHotkey.unregister()
    coDriveBridge.dispose()
    pet.dispose()
  }

  return {
    available: true,
    skydive,
    voiceHotkey,
    pet,
    coDriveBridge,
    isBackgroundWorkActive,
    syncPetLocales,
    connectIfHostSupportsObservation,
    disconnectObservation,
    dispose,
  }
}
