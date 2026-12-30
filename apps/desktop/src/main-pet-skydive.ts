/** Companion pet, Skydive overlay, Ghost Spotlight, WM input lease, and voice hotkey wiring for Electron main. */

import { fileURLToPath } from 'node:url'
import { BrowserWindow, net, type IpcMainInvokeEvent } from 'electron'
import {
  createGhostSpotlight,
  createObservationCoDriveBridge,
  shouldPetBeSkydivePassive,
  type ObservationCoDriveBridge,
} from './ghost-spotlight.ts'
import { syncPetWindowsLocale, type DesktopPetLocaleId } from './ipc.ts'
import { createVoiceHotkeyController } from './main-helpers.ts'
import { installDesktopPet, PET_IPC, type DesktopPetBroker } from './pet-desktop.ts'
import { installSkydiveWindow } from './skydive-window.ts'
import { createWmInputLease } from './wm-input-lease.ts'

/** Dependencies required to wire desktop companion pet and Skydive services in main. */
export interface MainCompanionServicesOptions {
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly assertProductSender: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly isSkydiveBlocked: () => boolean
  readonly petLocale: () => DesktopPetLocaleId
  readonly onBackgroundWorkActiveChange: (active: boolean) => void
  readonly onPetVisibilityChange: () => void
}

/** Handles for companion desktop surfaces owned by the Electron main process. */
export interface MainCompanionServices {
  readonly skydive: ReturnType<typeof installSkydiveWindow>
  readonly voiceHotkey: ReturnType<typeof createVoiceHotkeyController>
  readonly pet: DesktopPetBroker
  readonly coDriveBridge: ObservationCoDriveBridge
  readonly isBackgroundWorkActive: () => boolean
  readonly syncPetLocales: () => void
  readonly dispose: () => void
}

/** Install Skydive, desktop pet, voice hotkey, Ghost Spotlight, WM input lease, and observation Co-Drive bridge. */
export function installMainCompanionServices(options: MainCompanionServicesOptions): MainCompanionServices {
  const petRef: { current?: DesktopPetBroker } = {}
  const coDriveBridgeRef: { current?: ObservationCoDriveBridge } = {}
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

  const dispose = (): void => {
    skydive.dispose()
    voiceHotkey.unregister()
    coDriveBridge.dispose()
    pet.dispose()
  }

  return { skydive, voiceHotkey, pet, coDriveBridge, isBackgroundWorkActive, syncPetLocales, dispose }
}
