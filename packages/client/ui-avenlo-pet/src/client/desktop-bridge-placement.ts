/**
 * Window placement, home anchor, and native geometry reconciliation controller
 * extracted from `desktop-bridge.ts`.
 */
import type { PetDesktopApi, PetDesktopBounds, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { BridgeProjection, PetBridgeRemote } from './desktop-bridge-types.ts'

const PET_REVISION_CONFLICT_CODE = 'pet/revision-conflict'

function hasRevisionConflictCode(value: unknown): boolean | undefined {
  const remote = remoteErrorOf(value)
  if (remote !== undefined) return remote.code === PET_REVISION_CONFLICT_CODE
  if (typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string') {
    return value.code === PET_REVISION_CONFLICT_CODE
  }
  return undefined
}

function isStructuredRevisionConflict(error: unknown): boolean {
  const direct = hasRevisionConflictCode(error)
  if (direct !== undefined) return direct
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    const caused = hasRevisionConflictCode(error.cause)
    if (caused !== undefined) return caused
  }
  return false
}

function isRevisionConflictMessage(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes('revision conflict')
}

/** Host dependencies supplied to the desktop pet placement controller. */
export interface PetBridgePlacementHost {
  readonly desktop: PetDesktopApi
  readonly remote: PetBridgeRemote
  readonly lifetimeSignal: AbortSignal
  readonly cancelled: () => boolean
  readonly getView: () => PetView | undefined
  readonly getProjection: () => BridgeProjection | undefined
  readonly isCurrentProjection: (item: BridgeProjection) => boolean
  readonly fail: (error: unknown) => void
}

/** Controller managing desktop pet bounds, home anchor keys, and native placement sync. */
export interface PetBridgePlacementController {
  readonly requestedBounds: (frame: PetView) => PetDesktopBounds
  readonly requestedKey: (frame: PetView) => string
  readonly homeKey: (frame: PetView) => string
  readonly appliedHomeKey: () => string | undefined
  readonly setAppliedHomeKey: (key: string) => void
  readonly setAppliedPlacementKey: (key: string) => void
  readonly bumpPlacementRevision: (revision: number) => void
  readonly syncPlacement: () => void
  readonly handleNativePlacement: (event: Extract<PetDesktopEvent, { type: 'placement' }>) => Promise<void>
  readonly reset: () => void
}

/**
 * Create a placement controller reconciling persisted pet geometry with native window moves.
 * @param host - Desktop bridge APIs, state readers, and error handler.
 * @returns Placement computation and reconciliation handlers.
 */
export function createPetBridgePlacementController(host: PetBridgePlacementHost): PetBridgePlacementController {
  const { desktop, remote, lifetimeSignal, cancelled, getView, getProjection, isCurrentProjection, fail } = host

  let placementPending: { generation: number; bounds: PetDesktopBounds } | undefined
  let placementInFlightKey: string | undefined
  let placementWriting = false
  let placementRevision = 0
  let nativePlacement: { key: string; revision?: number } | undefined
  let preservedDragOriginKey: string | undefined
  let appliedPlacementKey = ''
  let openingPlacementKey = ''
  let placementOpening = false
  let queuedOpen: {
    item: BridgeProjection
    bounds: PetDesktopBounds
    key: string
    visible: boolean
    sizePercent: number
    homeKey: string
    home?: { anchor: PetView['profile']['anchor']; offsetX: number; offsetY: number }
  } | undefined
  let appliedHome: string | undefined

  const placementKey = (bounds: PetDesktopBounds): string => JSON.stringify([bounds.x, bounds.y, bounds.width, bounds.height])
  const requestedBounds = (frame: PetView): PetDesktopBounds => {
    const size = frame.profile.sizePx
    return { ...frame.placement, width: size, height: size }
  }
  const homeKey = (frame: PetView): string => JSON.stringify([frame.profile.anchor, frame.profile.offsetX, frame.profile.offsetY])
  const requestedKey = (frame: PetView): string => JSON.stringify([requestedBounds(frame), frame.profile.sizePercent, homeKey(frame)])

  const readPendingPlacement = (): { generation: number; bounds: PetDesktopBounds } | undefined => placementPending

  const flushPlacement = async (): Promise<void> => {
    if (placementWriting) return
    placementWriting = true
    let failed = false
    let failedOriginKey: string | undefined
    let conflictRetriedKey: string | undefined
    try {
      while (!cancelled()) {
        const pending = readPendingPlacement()
        if (pending === undefined) break
        placementPending = undefined
        const pendingKey = placementKey(pending.bounds)
        placementInFlightKey = pendingKey
        const view = getView()
        if (view === undefined || pending.generation !== view.renderer.generation) continue
        failedOriginKey = requestedKey(view)
        const expectedRevision = Math.max(view.revision, placementRevision)
        try {
          const result = await remote.configure({ placement: pending.bounds }, expectedRevision, lifetimeSignal)
          conflictRetriedKey = undefined
          placementRevision = Math.max(placementRevision, result.revision)
          const queuedDuringWrite = readPendingPlacement()
          if (
            queuedDuringWrite !== undefined
            && queuedDuringWrite.generation === pending.generation
            && placementKey(queuedDuringWrite.bounds) === pendingKey
          ) {
            placementPending = undefined
          }
          if (nativePlacement?.key === pendingKey) nativePlacement.revision = result.revision
        } catch (error) {
          const structuredConflict = isStructuredRevisionConflict(error)
          let latestView = getView()
          let latestRevision = latestView === undefined
            ? placementRevision
            : Math.max(latestView.revision, placementRevision)
          if (structuredConflict && latestRevision <= expectedRevision && !cancelled()) {
            await Promise.resolve()
            latestView = getView()
            latestRevision = latestView === undefined
              ? placementRevision
              : Math.max(latestView.revision, placementRevision)
          }
          const canRetryConflict = !cancelled()
            && conflictRetriedKey !== pendingKey
            && (structuredConflict || (isRevisionConflictMessage(error) && latestRevision > expectedRevision))
          if (canRetryConflict) {
            conflictRetriedKey = pendingKey
            if (readPendingPlacement() === undefined) {
              placementPending = pending
            }
            continue
          }
          throw error
        }
      }
    } catch (error) {
      failed = true
      preservedDragOriginKey = failedOriginKey
      nativePlacement = undefined
      placementPending = undefined
      fail(error)
    } finally {
      placementInFlightKey = undefined
      placementWriting = false
      if (!failed) syncPlacement()
    }
  }

  const flushNativePlacement = async (): Promise<void> => {
    if (placementOpening) return
    placementOpening = true
    try {
      while (!cancelled() && queuedOpen !== undefined) {
        const next = queuedOpen
        queuedOpen = undefined
        if (!isCurrentProjection(next.item)) continue
        const previousKey = appliedPlacementKey
        openingPlacementKey = next.key
        appliedPlacementKey = next.key
        try {
          const opened = await desktop.open({
            generation: next.item.generation, bounds: next.bounds, visible: next.visible,
            sizePercent: next.sizePercent, ...(next.home === undefined ? {} : { home: next.home }),
          })
          if (isCurrentProjection(next.item)) appliedHome = next.homeKey
          if (isCurrentProjection(next.item) && opened.generation !== next.item.generation) {
            throw new Error('Native pet generation mismatch')
          }
        } catch (error) {
          if (isCurrentProjection(next.item)) {
            if (appliedPlacementKey === next.key) appliedPlacementKey = previousKey
            fail(error)
          }
        } finally {
          openingPlacementKey = ''
        }
      }
    } finally {
      placementOpening = false
    }
  }

  function syncPlacement(): void {
    const item = getProjection()
    if (item === undefined || !isCurrentProjection(item) || !item.activated) return
    const view = getView()
    const frame = view?.pendingAppearance === null ? view : item.committed
    if (frame === undefined) return
    if (nativePlacement !== undefined) {
      if (placementWriting || placementPending !== undefined || nativePlacement.revision === undefined) return
      if (frame.revision < nativePlacement.revision
        || (frame.revision === nativePlacement.revision && placementKey(frame.placement) !== nativePlacement.key)) return
      nativePlacement = undefined
    }
    const placement = requestedBounds(frame)
    const key = requestedKey(frame)
    if (preservedDragOriginKey !== undefined) {
      if (key === preservedDragOriginKey) {
        queuedOpen = undefined
        return
      }
      preservedDragOriginKey = undefined
    }
    if (key === appliedPlacementKey || key === openingPlacementKey) {
      queuedOpen = undefined
      return
    }
    if (key === queuedOpen?.key) return
    const nextHomeKey = homeKey(frame)
    const home = appliedHome !== undefined && appliedHome !== nextHomeKey
      ? { anchor: frame.profile.anchor, offsetX: frame.profile.offsetX, offsetY: frame.profile.offsetY }
      : undefined
    queuedOpen = {
      item, bounds: placement, key, visible: frame.enabled, sizePercent: frame.profile.sizePercent, homeKey: nextHomeKey,
      ...(home === undefined ? {} : { home }),
    }
    void flushNativePlacement()
  }

  const currentTargetKey = (frame: PetView): string => {
    if (placementPending !== undefined) return placementKey(placementPending.bounds)
    if (placementInFlightKey !== undefined) return placementInFlightKey
    if (nativePlacement !== undefined) return nativePlacement.key
    return placementKey(frame.placement)
  }

  const handleNativePlacement = async (event: Extract<PetDesktopEvent, { type: 'placement' }>): Promise<void> => {
    const frame = getView()
    if (frame === undefined) return
    const key = placementKey(event.bounds)
    if (key === currentTargetKey(frame)) return
    appliedPlacementKey = requestedKey({ ...frame, placement: event.bounds })
    preservedDragOriginKey = undefined
    queuedOpen = undefined
    nativePlacement = { key }
    placementPending = { generation: event.generation, bounds: event.bounds }
    await flushPlacement()
  }

  const reset = (): void => {
    appliedPlacementKey = ''
    openingPlacementKey = ''
    placementInFlightKey = undefined
    queuedOpen = undefined
    nativePlacement = undefined
    preservedDragOriginKey = undefined
  }

  return {
    requestedBounds,
    requestedKey,
    homeKey,
    appliedHomeKey: () => appliedHome,
    setAppliedHomeKey: (key: string) => { appliedHome = key },
    setAppliedPlacementKey: (key: string) => { appliedPlacementKey = key },
    bumpPlacementRevision: (revision: number) => { placementRevision = Math.max(placementRevision, revision) },
    syncPlacement,
    handleNativePlacement,
    reset,
  }
}
