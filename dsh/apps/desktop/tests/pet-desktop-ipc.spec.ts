import { beforeEach, expect, it, vi } from 'vitest'
import { BrowserWindow } from 'electron'
import type { PetDesktopBounds, PetDesktopLayout } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetCommandHandlers, handlePetRendererMove, type PetLease } from '../src/pet-desktop-ipc.ts'

const electron = vi.hoisted(() => ({
  cursor: vi.fn<() => { x: number; y: number }>(() => ({ x: 120, y: 340 })),
}))

vi.mock('electron', () => ({
  BrowserWindow: class {
    readonly webContents = {}
  },
  screen: {
    getCursorScreenPoint: electron.cursor,
  },
}))

function createMockLease(initial: PetDesktopLayout) {
  let layout = initial
  const owner = new BrowserWindow()
  const window = new BrowserWindow()
  const setBounds = vi.fn<PetLease['handle']['setBounds']>(() => true)
  const setLockScreen = vi.fn(() => true)
  const getCursorScreenPoint = vi.fn(() => ({ x: 1980, y: 420 }))
  const lease: PetLease = {
    petId: 'avenlo-pet',
    generation: 3,
    owner,
    ownerContents: owner.webContents,
    petContents: window.webContents,
    ownerToken: undefined,
    ownerEpoch: undefined,
    tagged: false,
    loaded: false,
    rendererReady: false,
    readyAnnounced: false,
    waiters: new Set(),
    candidateAssets: new Map(),
    candidateAssetsGeneration: 0,
    candidateDelivered: false,
    candidatePrepared: false,
    activationRequested: false,
    commands: new Map(),
    todoRequests: new Map(),
    todoSeen: new Set(),
    reminderPending: new Map(),
    reminderSeen: new Set(),
    configuredBounds: { ...initial.bounds },
    normalBounds: { ...initial.bounds },
    menuOpen: false,
    unbind: vi.fn(),
    handle: {
      window,
      ready: Promise.resolve(),
      getLayout: () => ({ bounds: { ...layout.bounds }, viewport: { ...layout.viewport } }),
      setBounds,
      setLockScreen,
      getCursorScreenPoint,
      show: () => true,
      hide: () => true,
      close: () => true,
      destroy: () => true,
      dispose: vi.fn(),
      configureBounds: () => true,
      setInputState: () => true,
      setFullscreenSuppressed: () => true,
      setSkydivePassive: () => true,
    },
  }
  return {
    lease,
    setBounds,
    setLockScreen,
    getCursorScreenPoint,
    setLayout: (next: PetDesktopLayout) => { layout = next },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

it('pushes viewport message atomically and returns viewport when a transient move shifts the native window', () => {
  const initialViewport: PetDesktopBounds = { x: 0, y: 0, width: 1720, height: 1040 }
  const shiftedViewport: PetDesktopBounds = { x: 1920, y: 0, width: 1720, height: 1040 }
  const { lease, setBounds, setLayout } = createMockLease({
    bounds: { x: 1200, y: 400, width: 320, height: 320 },
    viewport: initialViewport,
  })
  setBounds.mockImplementation((next: PetDesktopBounds) => {
    setLayout({ bounds: next, viewport: next.x >= 1920 ? shiftedViewport : initialViewport })
    return true
  })
  const send = vi.fn()
  const commitLayoutAndNotify = vi.fn()
  const syncLeasePrimarySide = vi.fn()
  const checkGeneration = (l: PetLease, g: unknown): void => {
    if (g !== l.generation) throw new Error('stale generation')
  }

  // Same viewport: silent, returns undefined.
  expect(handlePetRendererMove(
    lease,
    { generation: 3, transient: true, bounds: { x: 1300, y: 400, width: 320, height: 320 } },
    checkGeneration,
    { send, commitLayoutAndNotify, syncLeasePrimarySide },
  )).toBeUndefined()
  expect(send).not.toHaveBeenCalled()

  // Shifted viewport: pushes viewport IPC immediately and returns { viewport }.
  expect(handlePetRendererMove(
    lease,
    { generation: 3, transient: true, bounds: { x: 2100, y: 400, width: 320, height: 320 } },
    checkGeneration,
    { send, commitLayoutAndNotify, syncLeasePrimarySide },
  )).toEqual({ viewport: shiftedViewport })
  expect(send).toHaveBeenCalledWith(lease, { type: 'viewport', generation: 3, viewport: shiftedViewport })
  expect(commitLayoutAndNotify).not.toHaveBeenCalled()
})

it('serves authenticated DIP cursor queries over rendererMove without touching window bounds', () => {
  const { lease, setBounds, getCursorScreenPoint } = createMockLease({
    bounds: { x: 100, y: 100, width: 320, height: 320 },
    viewport: { x: 0, y: 0, width: 1720, height: 1040 },
  })
  const deps = { send: vi.fn(), commitLayoutAndNotify: vi.fn(), syncLeasePrimarySide: vi.fn() }
  const checkGeneration = (l: PetLease, g: unknown): void => {
    if (g !== l.generation) throw new Error('stale generation')
  }

  expect(handlePetRendererMove(lease, { generation: 3, cursorOnly: true }, checkGeneration, deps))
    .toEqual({ cursor: { x: 1980, y: 420 } })
  expect(getCursorScreenPoint).toHaveBeenCalledTimes(1)
  expect(setBounds).not.toHaveBeenCalled()
  expect(deps.commitLayoutAndNotify).not.toHaveBeenCalled()

  // Rejects mixed geometry or non-boolean cursorOnly flags.
  expect(() => handlePetRendererMove(
    lease,
    { generation: 3, cursorOnly: true, bounds: { x: 0, y: 0, width: 320, height: 320 } },
    checkGeneration,
    deps,
  )).toThrow(/cursor query/)
  expect(() => handlePetRendererMove(lease, { generation: 3, cursorOnly: 'yes' }, checkGeneration, deps))
    .toThrow(/boolean/)
})

it('forwards behavior switches.lockScreen to handle.setLockScreen', () => {
  const { lease, setLockScreen } = createMockLease({
    bounds: { x: 100, y: 100, width: 320, height: 320 },
    viewport: { x: 0, y: 0, width: 1720, height: 1040 },
  })
  const handlers = createPetCommandHandlers({ syncLeaseGazeSuppressed: vi.fn() })
  handlers.behavior?.(lease, {
    frequency: { idle: 10, turn: 5, move: 5, action: 80 },
    physics: {
      gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: true,
      collisionShake: true, tiltGravity: true, shakeThrow: true,
    },
    switches: { clickSound: true, notifications: true, lockScreen: true, tray: true },
    fixed: false,
  })
  expect(setLockScreen).toHaveBeenCalledWith(true)
})
