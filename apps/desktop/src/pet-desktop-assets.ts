/**
 * Desktop pet appearance staging, asset transfer IPC handlers, and zero-copy
 * `dsh-app://pet/assets/...` HTTP protocol serving.
 */

import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type {
  PetDesktopAppearance, PetDesktopAsset, PetDesktopMessage,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetWindowHandle } from './pet-window.ts'
import { PET_IPC, runDesktopTeardown, type DesktopPetHudMessage } from './pet-ipc.ts'
import {
  ASSET_MIMES, ASSET_ROLES, appearancePayload, canonical, enumChoice, object,
  parsePetAssetBytes, positive, text, validateAssetDigest, validatedTransferAppearance,
} from './pet-ipc-validators.ts'

export interface CachedPetAsset {
  readonly bytes: Buffer
  readonly mime: PetDesktopAsset['mime']
}

export interface PetAssetTransfer {
  header: Record<string, unknown>
  assets: PetDesktopAsset[]
  cached: Map<string, CachedPetAsset>
  bytes: number
  timer: ReturnType<typeof setTimeout>
}

export interface PetAssetAck {
  name: string
  resolve(): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export interface PetAppearanceLease {
  petId: string
  handle: PetWindowHandle
  owner: BrowserWindow
  generation: number
  active?: PetDesktopAppearance | undefined
  candidate?: PetDesktopAppearance | undefined
  candidateAssets: Map<string, CachedPetAsset>
  candidateAssetsGeneration: number
  transfer?: PetAssetTransfer | undefined
  assetAck?: PetAssetAck | undefined
  candidateDelivered: boolean
  candidatePrepared: boolean
  activationRequested: boolean
  activationTimer?: ReturnType<typeof setTimeout> | undefined
}

export interface PetAppearanceDeps<L extends PetAppearanceLease> {
  readonly options: {
    readonly primary: () => BrowserWindow | undefined
    readonly readyTimeoutMs: number
    readonly maxAssetBytes: number
    readonly maxTotalAssetBytes: number
  }
  readonly leases: ReadonlyMap<string, L>
  readonly isDisposed: () => boolean
  readonly register: (channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => unknown) => void
  readonly requirePrimary: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly ownerLease: (value: unknown, requestedGeneration: unknown, requestedOwner?: unknown) => L
  readonly waitReady: (lease: L) => Promise<void>
  readonly send: (lease: L, message: PetDesktopMessage | DesktopPetHudMessage) => void
  readonly clearCandidateState: (lease: L, ackReason?: string) => void
}

const APPEARANCE_KEYS = [
  'ownerToken', 'petId', 'generation', 'requestId', 'appearanceId', 'appearanceVersion',
  'appearanceRevision', 'assets', 'catalog',
] as const

const SHA256_HEX = /^[a-f0-9]{64}$/u

/** Upper bound (ms) to wait for a pet renderer `activated` receipt before clearing stale activation state. */
export const PET_ACTIVATION_TIMEOUT_MS = 15_000

/** Clear any pending activation-receipt timeout on a pet appearance lease. */
export function clearPetActivationTimer(lease: PetAppearanceLease): void {
  if (lease.activationTimer === undefined) return
  clearTimeout(lease.activationTimer)
  lease.activationTimer = undefined
}

/** Register desktop pet appearance transfer, preview, present, activate, and discard IPC channels. */
export function registerPetAppearanceIpc<L extends PetAppearanceLease>(deps: PetAppearanceDeps<L>): void {
  const { options, leases, register, requirePrimary, ownerLease, waitReady, send, clearCandidateState } = deps

  const transferIdentity = (payload: unknown) => {
    const input = object(payload, ['ownerToken', 'petId', 'generation', 'requestId', 'appearanceRevision', 'asset'])
    const lease = ownerLease(input.petId, input.generation, input.ownerToken)
    const transfer = lease.transfer
    if (!transfer || transfer.header.requestId !== input.requestId || transfer.header.appearanceRevision !== input.appearanceRevision) {
      throw new Error('pet transfer identity mismatch')
    }
    return { lease, input, transfer }
  }

  const abortCandidate = (lease: L, candidate: PetDesktopAppearance): void => {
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
    clearPetActivationTimer(lease)
    const timer = setTimeout(() => {
      if (lease.activationTimer !== timer) return
      lease.activationTimer = undefined
      if (leases.get(lease.petId) !== lease || lease.candidate !== candidate || !lease.activationRequested) return
      console.warn(`pet: activation receipt timed out after ${String(PET_ACTIVATION_TIMEOUT_MS)}ms; clearing stale candidate (${lease.petId})`)
      lease.activationRequested = false
      clearCandidateState(lease, 'pet activation timeout')
    }, PET_ACTIVATION_TIMEOUT_MS)
    ;(timer as { unref?: () => void }).unref?.()
    lease.activationTimer = timer
    try {
      send(lease, { type: 'activate', generation: lease.generation, requestId: candidate.requestId, appearanceRevision: candidate.appearanceRevision })
    } catch (error) {
      clearPetActivationTimer(lease)
      lease.activationRequested = false
      throw error
    }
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
}

/** Create the transient `dsh-app://pet/assets/<petId>/<generation>/<sha256>` zero-copy responder. */
export function createPetAssetServer<L extends PetAppearanceLease>(
  deps: Pick<PetAppearanceDeps<L>, 'options' | 'leases' | 'isDisposed'>,
): (request: Request) => Response {
  const noStoreHeaders = { 'Cache-Control': 'no-store' } as const
  const empty = (status: number): Response => new Response(null, { status, headers: noStoreHeaders })

  return (request: Request): Response => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return empty(405)
    if (deps.isDisposed()) return empty(404)
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== 'dsh-app://pet') return empty(403)
    let url: URL
    try { url = new URL(request.url) } catch { return empty(400) }
    if (url.protocol !== 'dsh-app:' || url.hostname !== 'pet' || url.username !== '' || url.password !== '' || url.search !== '') return empty(400)
    const parts = url.pathname.split('/')
    if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'assets') return empty(404)
    const [rawPetId = '', rawGeneration = '', rawDigest = ''] = [parts[2], parts[3], parts[4]]
    let petId: string
    try { petId = decodeURIComponent(rawPetId); text(petId, 'petId') } catch { return empty(400) }
    if (!/^[1-9][0-9]{0,15}$/u.test(rawGeneration) || !SHA256_HEX.test(rawDigest)) return empty(400)
    const requestedGeneration = Number(rawGeneration)
    if (!Number.isSafeInteger(requestedGeneration)) return empty(400)
    const lease = deps.leases.get(petId)
    const cached = lease && !lease.handle.window.isDestroyed() && deps.options.primary() === lease.owner && !lease.owner.isDestroyed()
      && lease.generation === requestedGeneration && lease.candidateAssetsGeneration === requestedGeneration
      ? lease.candidateAssets.get(rawDigest)
      : undefined
    if (cached === undefined) return empty(404)
    let body: Uint8Array<ArrayBuffer> | null = null
    if (request.method !== 'HEAD') {
      body = cached.bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(cached.bytes.buffer, cached.bytes.byteOffset, cached.bytes.byteLength)
        : new Uint8Array(cached.bytes)
    }
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': cached.mime, 'Content-Length': String(cached.bytes.byteLength), 'Cache-Control': 'no-store' },
    })
  }
}
