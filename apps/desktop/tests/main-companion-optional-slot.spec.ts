import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { resolveDesktopCompanionEnabled } from '../src/ipc.ts'
import { installMainCompanionServices, probeHostObservationExtension } from '../src/main-pet-skydive.ts'
import { PET_IPC } from '../src/pet-ipc.ts'
import { SKYDIVE_IPC } from '../src/skydive-protocol.ts'

const mocks = vi.hoisted(() => ({
  browserWindowCtor: vi.fn(),
  getAllWindows: vi.fn(() => []),
  registerShortcut: vi.fn(() => true),
  unregisterShortcut: vi.fn(),
  handlers: new Map<string, (event: IpcMainInvokeEvent, arg?: unknown) => unknown>(),
  removeHandler: vi.fn<(channel: string) => void>(),
  screenOn: vi.fn(),
  screenRemoveListener: vi.fn(),
  netFetch: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: Object.assign(function (...args: unknown[]) {
    mocks.browserWindowCtor(...args)
    throw new Error('BrowserWindow must not be created when companion slot is disabled')
  }, { getAllWindows: mocks.getAllWindows }),
  globalShortcut: {
    register: mocks.registerShortcut,
    unregister: mocks.unregisterShortcut,
  },
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, arg?: unknown) => unknown) => {
      mocks.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocks.removeHandler(channel)
      mocks.handlers.delete(channel)
    },
  },
  net: { fetch: mocks.netFetch },
  nativeTheme: { shouldUseDarkColors: false },
  Notification: Object.assign(vi.fn(), { isSupported: () => false }),
  screen: {
    on: mocks.screenOn,
    removeListener: mocks.screenRemoveListener,
    getAllDisplays: () => [],
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
}))

const trustedFrame = { url: 'dsh-app://app/index.html' }
const trustedSender = { mainFrame: trustedFrame }
const trustedEvent = { sender: trustedSender, senderFrame: trustedFrame } as unknown as IpcMainInvokeEvent
const untrustedEvent = { sender: {}, senderFrame: { url: 'https://evil.example/' } } as unknown as IpcMainInvokeEvent
const fakeMainWindow = {} as BrowserWindow

beforeEach(() => {
  mocks.browserWindowCtor.mockClear()
  mocks.registerShortcut.mockClear()
  mocks.unregisterShortcut.mockClear()
  mocks.removeHandler.mockClear()
  mocks.screenOn.mockClear()
  mocks.screenRemoveListener.mockClear()
  mocks.netFetch.mockReset()
  mocks.handlers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('resolves optional companion slot enablement from env flags with backward-compatible default true', () => {
  expect(resolveDesktopCompanionEnabled({})).toBe(true)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_COMPANION: '1' })).toBe(true)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_COMPANION: '0' })).toBe(false)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_COMPANION: 'false' })).toBe(false)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_COMPANION: 'off' })).toBe(false)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_DISABLE_COMPANION: '1' })).toBe(false)
  expect(resolveDesktopCompanionEnabled({ AVENLO_DESKTOP_DISABLE_COMPANION: 'true' })).toBe(false)
})

it('installs a zero-window, zero-shortcut, safe-degrading slot when disabled', async () => {
  const onBackgroundWorkActiveChange = vi.fn()
  const onPetVisibilityChange = vi.fn()
  const slot = installMainCompanionServices({
    enabled: false,
    getMainWindow: () => fakeMainWindow,
    assertProductSender: (event) => {
      if (event !== trustedEvent) throw new Error('rejected unowned renderer')
      return fakeMainWindow
    },
    isSkydiveBlocked: () => false,
    petLocale: () => 'zh',
    onBackgroundWorkActiveChange,
    onPetVisibilityChange,
  })

  expect(slot.available).toBe(false)
  expect(mocks.browserWindowCtor).not.toHaveBeenCalled()
  expect(mocks.registerShortcut).not.toHaveBeenCalled()
  expect(mocks.screenOn).not.toHaveBeenCalled()
  expect(slot.isBackgroundWorkActive()).toBe(false)
  expect(slot.skydive.isActive()).toBe(false)
  expect(slot.pet.isVisible()).toBe(false)
  expect(slot.pet.toggleVisibility()).toBe(false)
  expect(slot.pet.triggerGlobalVoiceToggle()).toBe(false)
  expect(slot.pet.publishCoDrive({ active: true, sessionId: 's1', phase: 'spotlight' })).toBe(false)
  expect(slot.pet.serveAsset(new Request('dsh-app://pet/assets/a')).status).toBe(404)
  expect(await slot.connectIfHostSupportsObservation('http://127.0.0.1:3000', 'sid=1')).toBe(false)
  expect(mocks.netFetch).not.toHaveBeenCalled()

  // Trusted IPC probes degrade gracefully with available: false instead of throwing.
  expect(mocks.handlers.get(SKYDIVE_IPC.sync)!(trustedEvent)).toEqual({ available: false, shortcut: false })
  expect(mocks.handlers.get(SKYDIVE_IPC.input)!(trustedEvent)).toBe(false)
  expect(mocks.handlers.get(PET_IPC.claimOwner)!(trustedEvent)).toEqual({ available: false, granted: false })
  expect(mocks.handlers.get(PET_IPC.open)!(trustedEvent)).toEqual({ available: false })
  expect(mocks.handlers.get(PET_IPC.reminderAttention)!(trustedEvent)).toEqual({ available: false, shown: false })

  // Sender authorization remains enforced on disabled fallback handlers.
  expect(() => mocks.handlers.get(SKYDIVE_IPC.sync)!(untrustedEvent)).toThrow('rejected unowned renderer')
  expect(() => mocks.handlers.get(PET_IPC.open)!(untrustedEvent)).toThrow('rejected unowned renderer')

  // Safe no-ops for lifecycle hooks.
  slot.syncPetLocales()
  slot.skydive.suspend()
  slot.pet.reconcileAfterResume()
  slot.pet.handleGpuProcessGone()
  slot.voiceHotkey.unregister()
  slot.disconnectObservation()
  expect(onBackgroundWorkActiveChange).not.toHaveBeenCalled()
  expect(onPetVisibilityChange).not.toHaveBeenCalled()

  // Idempotent dispose removes all fallback IPC handlers once.
  const countBefore = mocks.handlers.size
  expect(countBefore).toBeGreaterThan(0)
  slot.dispose()
  expect(mocks.handlers.size).toBe(0)
  expect(mocks.removeHandler).toHaveBeenCalledTimes(countBefore)
  slot.dispose()
  expect(mocks.removeHandler).toHaveBeenCalledTimes(countBefore)
})

it('probes Host avenloObservation/getSettings safely before connecting Co-Drive bridge', async () => {
  const readBody = (init?: RequestInit): string => typeof init?.body === 'string' ? init.body : ''
  const okFetch = vi.fn((_input: string, init?: RequestInit) => {
    const parsed = JSON.parse(readBody(init)) as { rpcId: string; method: string }
    expect(parsed.method).toBe('avenloObservation/getSettings')
    return Promise.resolve(new Response(JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: {} } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
  })
  expect(await probeHostObservationExtension('http://127.0.0.1:4321', 'cookie=1', okFetch)).toBe(true)

  const missingFetch = vi.fn(() => Promise.resolve(new Response('not found', { status: 404 })))
  expect(await probeHostObservationExtension('http://127.0.0.1:4321', 'cookie=1', missingFetch)).toBe(false)

  const rpcErrFetch = vi.fn((_input: string, init?: RequestInit) => {
    const parsed = JSON.parse(readBody(init)) as { rpcId: string }
    return Promise.resolve(new Response(JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: false } }), {
      status: 200,
    }))
  })
  expect(await probeHostObservationExtension('http://127.0.0.1:4321', 'cookie=1', rpcErrFetch)).toBe(false)

  const throwFetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')))
  expect(await probeHostObservationExtension('http://127.0.0.1:4321', 'cookie=1', throwFetch)).toBe(false)

  expect(await probeHostObservationExtension('not-a-url', 'cookie=1', okFetch)).toBe(false)
})
