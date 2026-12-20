// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PetDesktopApi, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { PET_IPC } from '../src/pet-ipc.ts'

type IpcListener = (event: unknown, message: unknown) => void

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn<(name: string, api: PetDesktopApi | PetRendererApi) => void>() },
  ipcRenderer: {
    invoke: vi.fn<(channel: string, payload?: unknown) => Promise<unknown>>(),
    on: vi.fn<(channel: string, listener: IpcListener) => void>(),
    off: vi.fn<(channel: string, listener: IpcListener) => void>(),
  },
}))
vi.mock('electron', () => electron)
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); vi.stubGlobal('process', { ...process, isMainFrame: true }) })
afterEach(() => { vi.unstubAllGlobals() })

it('only exposes fixed actions to the owning primary renderer', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  const api: PetDesktopApi = createDesktopPetApi()
  await api.open({ generation: 1 }); await api.hide()
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([[PET_IPC.open, { generation: 1 }], [PET_IPC.hide]])
  expect(api).not.toHaveProperty('invoke')
  expect(api).not.toHaveProperty('readFile')
  const listener = vi.fn()
  const dispose = api.subscribe(listener)
  const handler = electron.ipcRenderer.on.mock.calls[0]?.[1]
  if (!handler) throw new Error('missing IPC event listener')
  handler({}, { type: 'ready', generation: 1 })
  expect(listener).toHaveBeenCalledWith({ type: 'ready', generation: 1 })
  dispose()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(PET_IPC.event, handler)
})

it('multi-pet primary preload forwards an explicit target without exposing arbitrary IPC', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  const api = createDesktopPetApi()
  await api.open({ petId: 'alpha', generation: 3 })
  await api.hide('alpha')
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    [PET_IPC.open, { petId: 'alpha', generation: 3 }], [PET_IPC.hide, 'alpha'],
  ])
  expect(api).not.toHaveProperty('invoke')
})

it('retains the current owner claim and forwards generation-fenced hides', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  electron.ipcRenderer.invoke.mockImplementation(async channel => channel === PET_IPC.claimOwner ? { ownerToken: 'owner-one' } : undefined)
  const api = createDesktopPetApi()
  if (api.claimOwner === undefined || api.currentOwner === undefined) throw new Error('owner claim API is missing')
  expect(api.currentOwner()).toBeNull()
  expect(await api.claimOwner({ expectedOwner: null })).toEqual({ ownerToken: 'owner-one' })
  expect(api.currentOwner()).toBe('owner-one')
  await api.hide('alpha', 3, 'owner-one')
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    [PET_IPC.claimOwner, { expectedOwner: null }],
    [PET_IPC.hide, { ownerToken: 'owner-one', petId: 'alpha', generation: 3 }],
  ])
})

it('exposes only renderer actions to the exact owned pet main frame', async () => {
  vi.stubGlobal('location', new URL('dsh-app://pet/index.html'))
  await import('../src/preload-pet.ts')
  const api = electron.contextBridge.exposeInMainWorld.mock.calls[0]?.[1]
  if (!api || !('ready' in api)) throw new Error('missing pet renderer API')
  expect(electron.contextBridge.exposeInMainWorld.mock.calls[0]?.[0]).toBe('dshPet')
  await api.ready(); await api.input(1, { interactive: true, dragging: false, menuOpen: false })
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    [PET_IPC.rendererReady],
    [PET_IPC.rendererInput, { generation: 1, state: { interactive: true, dragging: false, menuOpen: false } }],
  ])
  expect(api).not.toHaveProperty('open')
  expect(api).not.toHaveProperty('deviceInfo')
  expect(api).not.toHaveProperty('microphone')
  const dispose = api.subscribe(vi.fn())
  const handler = electron.ipcRenderer.on.mock.calls[0]?.[1]
  dispose()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(PET_IPC.message, handler)
})

it.each([
  'dsh-app://app/index.html',
  'dsh-app://pet/other.html',
  'dsh-app://pet/index.html?x=1',
  'https://pet/index.html',
])('does not expose renderer privileges to %s', async (url) => {
  vi.stubGlobal('location', new URL(url))
  await import('../src/preload-pet.ts')
  expect(electron.contextBridge.exposeInMainWorld).not.toHaveBeenCalled()
})

it('does not expose renderer privileges to a child frame', async () => {
  vi.stubGlobal('location', new URL('dsh-app://pet/index.html'))
  vi.stubGlobal('process', { ...process, isMainFrame: false })
  await import('../src/preload-pet.ts')
  expect(electron.contextBridge.exposeInMainWorld).not.toHaveBeenCalled()
})

it('serializes replacement while an earlier appearance begin is still pending', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  let finishBegin!: () => void
  const pending = new Promise<void>((resolve) => { finishBegin = resolve })
  let begins = 0
  electron.ipcRenderer.invoke.mockImplementation(async (channel) => {
    if (channel === PET_IPC.presentBegin && ++begins === 1) await pending
  })
  const api = createDesktopPetApi()
  const appearance = { generation: 1, requestId: 'one', appearanceId: 'dragon', appearanceVersion: '1', appearanceRevision: 1,
    assets: [{ name: 'idle', role: 'idle' as const, mime: 'video/webm' as const, dataBase64: 'YQ==', digest: '0'.repeat(64) }],
    catalog: { actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } } }
  const first = api.present(appearance)
  const firstResult = expect(first).rejects.toThrow(/superseded/)
  await Promise.resolve()
  const second = api.present({ ...appearance, requestId: 'two', appearanceRevision: 2 })
  await Promise.resolve()
  expect(begins).toBe(1)
  finishBegin()
  await firstResult
  await second
  expect(begins).toBe(2)
  const calls = electron.ipcRenderer.invoke.mock.calls
  const secondBegin = calls.findIndex(([channel, payload]) => channel === PET_IPC.presentBegin && (payload as { requestId: string }).requestId === 'two')
  const oldAborts = calls.map(([channel, payload], index) => ({ channel, payload, index })).filter(call => call.channel === PET_IPC.presentAbort && (call.payload as { requestId: string }).requestId === 'one')
  expect(oldAborts.at(-1)!.index).toBeLessThan(secondBegin)
})

it('cancels a pending transfer without waiting for a replacement appearance', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  let finishBegin!: () => void
  const pending = new Promise<void>((resolve) => { finishBegin = resolve })
  electron.ipcRenderer.invoke.mockImplementation(async (channel) => { if (channel === PET_IPC.presentBegin) await pending })
  const api = createDesktopPetApi()
  const appearance = { generation: 1, requestId: 'one', appearanceId: 'dragon', appearanceVersion: '1', appearanceRevision: 1,
    assets: [{ name: 'idle', role: 'idle' as const, mime: 'video/webm' as const, dataBase64: 'YQ==', digest: '0'.repeat(64) }],
    catalog: { actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } } }
  const presenting = api.present(appearance)
  const cancelled = expect(presenting).rejects.toThrow(/superseded/)
  await Promise.resolve()
  const discarding = api.discard({ generation: 1, requestId: 'one', appearanceRevision: 1 })
  finishBegin()
  await cancelled; await discarding
  expect(electron.ipcRenderer.invoke.mock.calls.some(([channel]) => channel === PET_IPC.presentAsset)).toBe(false)
  expect(electron.ipcRenderer.invoke).toHaveBeenCalledWith(PET_IPC.presentAbort, expect.objectContaining({ requestId: 'one' }))
})

it('transfers binary Uint8Array payloads over PET_IPC.presentAsset without redundant base64 strings', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  electron.ipcRenderer.invoke.mockResolvedValue(undefined)
  const api = createDesktopPetApi()
  const rawWave = new Uint8Array([9, 8, 7, 6])
  await api.present({
    petId: 'alpha',
    generation: 2,
    requestId: 'bin-present',
    appearanceId: 'dragon',
    appearanceVersion: '1',
    appearanceRevision: 1,
    assets: [
      { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('hello'), digest: 'a'.repeat(64) },
      { name: 'wave', role: 'action', mime: 'video/webm', dataBase64: '', bytes: rawWave, digest: 'b'.repeat(64) },
    ],
    catalog: {
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'wave', role: 'action', pool: 'click' },
      ],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    },
  })

  const assetCalls = electron.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === PET_IPC.presentAsset)
  expect(assetCalls).toHaveLength(2)
  const firstPayload = assetCalls[0]?.[1] as { asset: { bytes?: Uint8Array; dataBase64?: string } }
  const secondPayload = assetCalls[1]?.[1] as { asset: { bytes?: Uint8Array; dataBase64?: string } }
  expect(firstPayload.asset.bytes).toEqual(new Uint8Array([104, 101, 108, 108, 111]))
  expect('dataBase64' in firstPayload.asset).toBe(false)
  expect(secondPayload.asset.bytes).toBe(rawWave)
  expect('dataBase64' in secondPayload.asset).toBe(false)
})

it('clears lastPresentations tracking after activate succeeds so the next switch does not discard an already-activated appearance', async () => {
  const { createDesktopPetApi } = await import('../src/preload-pet-control.ts')
  electron.ipcRenderer.invoke.mockResolvedValue(undefined)
  const api = createDesktopPetApi()
  const baseAppearance = {
    petId: 'alpha',
    generation: 1,
    appearanceId: 'dragon',
    appearanceVersion: '1',
    assets: [{ name: 'idle', role: 'idle' as const, mime: 'video/webm' as const, dataBase64: 'YQ==', digest: '0'.repeat(64) }],
    catalog: {
      actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }],
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    },
  }

  await api.present({ ...baseAppearance, requestId: 'req-1', appearanceRevision: 1 })
  await api.activate({ petId: 'alpha', generation: 1, requestId: 'req-1', appearanceRevision: 1 })
  await api.present({ ...baseAppearance, requestId: 'req-2', appearanceRevision: 2 })

  expect(electron.ipcRenderer.invoke).not.toHaveBeenCalledWith(
    PET_IPC.discard,
    expect.objectContaining({ requestId: 'req-1' }),
  )
})

it('syncs updated viewport from transient move responses to subscribe listeners while resolving void', async () => {
  vi.stubGlobal('location', new URL('dsh-app://pet/index.html'))
  const viewport = { x: 1920, y: -100, width: 1720, height: 1280 }
  electron.ipcRenderer.invoke.mockResolvedValueOnce({ viewport }).mockResolvedValueOnce(undefined)
  await import('../src/preload-pet.ts')
  const api = electron.contextBridge.exposeInMainWorld.mock.calls[0]?.[1]
  if (!api || !('move' in api)) throw new Error('missing pet renderer API')
  const received: unknown[] = []
  const dispose = api.subscribe((message) => { received.push(message) })
  await expect(api.move(3, { x: 2100, y: 200, width: 320, height: 320 }, { transient: true })).resolves.toBeUndefined()
  await expect(api.move(3, { x: 2120, y: 200, width: 320, height: 320 }, { transient: true })).resolves.toBeUndefined()
  expect(received).toEqual([{ type: 'viewport', generation: 3, viewport }])
  dispose()
})
