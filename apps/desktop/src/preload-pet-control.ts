import type { PetAppearanceDecision, PetDesktopApi, PetDesktopAsset } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { ipcRenderer } from 'electron'
import { PET_IPC } from './pet-ipc.ts'

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function hasCanonicalBase64Padding(base64: string): boolean {
  if (base64.endsWith('==')) {
    const idx = BASE64_ALPHABET.indexOf(base64[base64.length - 3] ?? '')
    return idx >= 0 && (idx & 0x0f) === 0
  }
  if (base64.endsWith('=')) {
    const idx = BASE64_ALPHABET.indexOf(base64[base64.length - 2] ?? '')
    return idx >= 0 && (idx & 0x03) === 0
  }
  return true
}

function decodePetAssetBytes(asset: PetDesktopAsset): Uint8Array {
  if (asset.bytes instanceof Uint8Array) {
    if (asset.bytes.byteLength === 0) throw new TypeError('invalid pet asset size')
    return asset.bytes
  }
  const data = asset.dataBase64
  if (typeof data !== 'string' || data.length === 0 || !CANONICAL_BASE64.test(data) || !hasCanonicalBase64Padding(data)) {
    throw new TypeError('invalid pet asset base64 or size')
  }
  const binary = atob(data)
  if (binary.length === 0) throw new TypeError('invalid pet asset size')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/** 既有主窗口内的受限桌宠桥。 */
export function createDesktopPetApi(): PetDesktopApi {
  let currentOwner: string | null = null
  const activeTransfers = new Map<string, {
    identity: PetAppearanceDecision
    cancelled: boolean
    done: Promise<void>
    cancel(): Promise<void>
  }>()
  const lastPresentations = new Map<string, PetAppearanceDecision>()
  let listeningForOwnerRevocation = false
  const ensureOwnerRevocationListener = (): void => {
    if (listeningForOwnerRevocation) return
    listeningForOwnerRevocation = true
    ipcRenderer.on(PET_IPC.ownerRevoked, (_event: Electron.IpcRendererEvent, payload: unknown) => {
      if (currentOwner === null) return
      if (payload === null || typeof payload !== 'object') {
        currentOwner = null
        lastPresentations.clear()
        return
      }
      const revoked: unknown = Reflect.get(payload, 'ownerToken')
      if (revoked === undefined || revoked === currentOwner) {
        currentOwner = null
        lastPresentations.clear()
      }
    })
  }
  const logCleanupFailure = (error: unknown): void => {
    console.warn('pet: appearance transfer cleanup failed', error instanceof Error ? error.name : typeof error)
  }
  return {
    currentOwner: () => currentOwner,
    async claimOwner(request) {
      ensureOwnerRevocationListener()
      const result: unknown = await ipcRenderer.invoke(PET_IPC.claimOwner, request)
      if (result === null || typeof result !== 'object') throw new Error('pet owner claim returned invalid data')
      const token: unknown = Reflect.get(result, 'ownerToken')
      if (typeof token !== 'string' || token.length === 0) throw new Error('pet owner claim returned invalid token')
      if (currentOwner !== request.expectedOwner) throw new Error('pet owner claim superseded')
      currentOwner = token
      return { ownerToken: token }
    },
    open: request => ipcRenderer.invoke(PET_IPC.open, request),
    hide: (petId, generation, ownerToken) => ownerToken === undefined
      ? petId === undefined ? ipcRenderer.invoke(PET_IPC.hide) : ipcRenderer.invoke(PET_IPC.hide, petId)
      : ipcRenderer.invoke(PET_IPC.hide, { petId, generation, ownerToken }),
    preview: appearance => ipcRenderer.invoke(PET_IPC.preview, appearance),
    async present(appearance) {
      const { assets, ...header } = appearance
      const identity: PetAppearanceDecision = {
        ...(appearance.ownerToken === undefined ? {} : { ownerToken: appearance.ownerToken }),
        ...(appearance.petId === undefined ? {} : { petId: appearance.petId }),
        generation: appearance.generation,
        requestId: appearance.requestId,
        appearanceRevision: appearance.appearanceRevision,
      }
      const key = appearance.petId ?? ''
      const previous = activeTransfers.get(key)
      const settled = Promise.withResolvers<void>()
      const transfer = {
        identity,
        cancelled: false,
        done: settled.promise,
        async cancel() {
          this.cancelled = true
          await ipcRenderer.invoke(PET_IPC.presentAbort, identity).catch(logCleanupFailure)
          await ipcRenderer.invoke(PET_IPC.discard, identity).catch(logCleanupFailure)
        },
      }
      const assertCurrent = (): void => { if (transfer.cancelled) throw new Error('pet transfer superseded') }
      activeTransfers.set(key, transfer)
      try {
        if (previous) { await previous.cancel(); await previous.done }
        assertCurrent()
        const lastPresentation = lastPresentations.get(key)
        if (lastPresentation) await ipcRenderer.invoke(PET_IPC.discard, lastPresentation).catch(logCleanupFailure)
        assertCurrent()
        await ipcRenderer.invoke(PET_IPC.presentBegin, header)
        for (const asset of assets) {
          assertCurrent()
          const bytes = decodePetAssetBytes(asset)
          await ipcRenderer.invoke(PET_IPC.presentAsset, {
            ...identity,
            asset: {
              name: asset.name,
              role: asset.role,
              mime: asset.mime,
              bytes,
              digest: asset.digest,
            },
          })
        }
        assertCurrent()
        await ipcRenderer.invoke(PET_IPC.presentFinish, identity)
        lastPresentations.set(key, identity)
      } catch (error) {
        await ipcRenderer.invoke(PET_IPC.presentAbort, identity).catch(logCleanupFailure)
        throw error
      } finally {
        settled.resolve()
        if (activeTransfers.get(key) === transfer) activeTransfers.delete(key)
      }
    },
    async activate(request) {
      await ipcRenderer.invoke(PET_IPC.activate, request)
      lastPresentations.delete(request.petId ?? '')
    },
    async discard(request) {
      const transfer = activeTransfers.get(request.petId ?? '')
      if (
        transfer
        && transfer.identity.ownerToken === request.ownerToken
        && transfer.identity.generation === request.generation
        && transfer.identity.requestId === request.requestId
        && transfer.identity.appearanceRevision === request.appearanceRevision
      ) {
        await transfer.cancel()
        await transfer.done
        return
      }
      await ipcRenderer.invoke(PET_IPC.discard, request)
    },
    command: command => ipcRenderer.invoke(PET_IPC.command, command),
    notice: request => ipcRenderer.invoke(PET_IPC.notice, request),
    async reminderAttention(request) {
      const acknowledgement: unknown = await ipcRenderer.invoke(PET_IPC.reminderAttention, request)
      return acknowledgement === true
    },
    setVoiceHotkey: hotkey => ipcRenderer.invoke(PET_IPC.setVoiceHotkey, hotkey),
    focusMainWindow: () => ipcRenderer.invoke(PET_IPC.focusMainWindow),
    subscribe(listener) {
      const handle = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]): void => { listener(event) }
      ipcRenderer.on(PET_IPC.event, handle)
      return () => { ipcRenderer.off(PET_IPC.event, handle) }
    },
  }
}
