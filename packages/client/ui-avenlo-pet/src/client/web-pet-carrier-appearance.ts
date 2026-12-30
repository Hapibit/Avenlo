/**
 * Appearance preparation, activation, and discard lifecycle helpers extracted from
 * `web-pet-carrier.ts` to keep the browser pet carrier cleanly below its file-size ceiling.
 */
import type {
  PetAppearanceDecision,
  PetDesktopApi,
  PetDesktopAppearance,
  PetDesktopAsset,
  PetDesktopEvent,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import {
  buildAssetId,
  clearIdleLoop,
  clearVideoSource,
  decodeFirstFrame,
  playBaseLoop,
  retainActiveAssets,
  syncSpeakingVisual,
  type PetSlot,
  type PreparedCandidate,
} from './web-pet-carrier-assets.ts'

/** Decode and display an initial idle-only preview without emitting prepared/activated receipts. */
export async function previewCarrierAppearance(input: {
  readonly slot: PetSlot
  readonly appearance: PetDesktopAppearance
  readonly isDisposed: () => boolean
}): Promise<void> {
  const { slot, appearance, isDisposed } = input
  const readActive = (): PreparedCandidate | undefined => slot.active
  if (readActive() !== undefined) return
  const idle = appearance.assets.find(asset => asset.role === 'idle') ?? appearance.assets[0]
  if (idle === undefined) return
  const previewPack: PreparedCandidate = {
    requestId: appearance.requestId,
    appearanceId: appearance.appearanceId,
    appearanceVersion: appearance.appearanceVersion,
    appearanceRevision: appearance.appearanceRevision,
    assets: new Map([[idle.name, idle]]),
    catalog: appearance.catalog,
    idleName: idle.name,
    speakingName: undefined,
    actionNames: [],
  }
  const url = slot.assetCache.getOrCreate(buildAssetId(previewPack, idle), idle)
  if (url === undefined) return
  slot.previewAbort?.abort()
  const controller = new AbortController()
  slot.previewAbort = controller
  let ok = false
  try {
    ok = await decodeFirstFrame(url, controller.signal)
  } finally {
    if (slot.previewAbort === controller) delete slot.previewAbort
  }
  if (!ok || controller.signal.aborted || isDisposed() || slot.generation !== appearance.generation || readActive() !== undefined) return
  slot.active = previewPack
  slot.root.dataset.hidden = slot.visible ? 'false' : 'true'
  if (slot.visible) playBaseLoop(slot)
}

/** Decode and stage a candidate browser pet appearance pack, emitting `prepared` on completion. */
export async function prepareCarrierAppearance(input: {
  readonly slot: PetSlot
  readonly petId: string
  readonly appearance: PetDesktopAppearance
  readonly tokenField: string | undefined
  readonly isDisposed: () => boolean
  readonly emit: (event: PetDesktopEvent) => void
}): Promise<void> {
  const { slot, petId, appearance, tokenField, isDisposed, emit } = input
  const assetMap = new Map<string, PetDesktopAsset>()
  let idleName: string | undefined
  let speakingName: string | undefined
  const actionNames: string[] = []
  for (const asset of appearance.assets) {
    assetMap.set(asset.name, asset)
    if (asset.role === 'idle' && idleName === undefined) idleName = asset.name
    else if (asset.role === 'speaking' && speakingName === undefined) speakingName = asset.name
    else if (asset.role === 'action') actionNames.push(asset.name)
  }
  slot.preparing?.controller.abort()
  slot.prepared = undefined
  const controller = new AbortController()
  slot.preparing = { requestId: appearance.requestId, controller }
  const candidate: PreparedCandidate = {
    requestId: appearance.requestId,
    appearanceId: appearance.appearanceId,
    appearanceVersion: appearance.appearanceVersion,
    appearanceRevision: appearance.appearanceRevision,
    assets: assetMap,
    catalog: appearance.catalog,
    idleName,
    speakingName,
    actionNames,
  }
  const idle = idleName === undefined ? undefined : assetMap.get(idleName)
  const assetUrl = idle === undefined ? undefined : slot.assetCache.getOrCreate(buildAssetId(candidate, idle), idle)
  const stillPreparing = () => slot.preparing?.controller === controller
  const ok = assetUrl !== undefined && await decodeFirstFrame(assetUrl, controller.signal)
  if (isDisposed() || controller.signal.aborted || !stillPreparing() || slot.generation !== appearance.generation) return
  delete slot.preparing
  if (ok) slot.prepared = candidate
  else retainActiveAssets(slot)
  emit({
    type: 'prepared',
    generation: appearance.generation,
    requestId: appearance.requestId,
    appearanceRevision: appearance.appearanceRevision,
    ok,
    ...(ok ? {} : { reason: idle === undefined ? 'missing-idle' : 'decode-error' }),
    petId,
    ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
  })
}

/** Promote a previously prepared appearance pack to active playback and prune stale blob URLs. */
export function activateCarrierAppearance(input: {
  readonly slot: PetSlot
  readonly petId: string
  readonly decision: PetAppearanceDecision
  readonly tokenField: string | undefined
  readonly isDisposed: () => boolean
  readonly armIdleLoop: (slot: PetSlot) => void
  readonly emit: (event: PetDesktopEvent) => void
}): void {
  const { slot, petId, decision, tokenField, isDisposed, armIdleLoop, emit } = input
  if (!slot.prepared || slot.prepared.requestId !== decision.requestId) return
  const nextPack = slot.prepared
  const activeIds = new Set([...nextPack.assets.values()].map(asset => buildAssetId(nextPack, asset)))
  slot.active = nextPack
  slot.prepared = undefined
  slot.sleepStarting = undefined
  if (!nextPack.catalog.actions.some(action => action.pool === 'sleep' && action.sleepPhase === 'loop')) slot.sleeping = false
  slot.panelCtrl.updateSleepButton()
  if (slot.active.assets.size > 0) {
    const currentClip = slot.currentClipName
    const currentAsset = currentClip === undefined ? undefined : nextPack.assets.get(currentClip)
    if (currentAsset === undefined || !activeIds.has(buildAssetId(nextPack, currentAsset))) clearVideoSource(slot)
  }
  slot.assetCache.retainOnly(activeIds)
  slot.root.dataset.hidden = slot.visible ? 'false' : 'true'
  if (slot.visible) {
    playBaseLoop(slot)
    armIdleLoop(slot)
  }
  queueMicrotask(() => {
    if (isDisposed()) return
    emit({
      type: 'activated',
      generation: decision.generation,
      requestId: decision.requestId,
      appearanceRevision: decision.appearanceRevision,
      petId,
      ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
    })
  })
}

/** Cancel or discard a staged appearance pack matching `decision.requestId`. */
export function discardCarrierAppearance(slot: PetSlot, decision: PetAppearanceDecision): void {
  if (slot.preparing?.requestId !== decision.requestId && slot.prepared?.requestId !== decision.requestId) return
  if (slot.preparing?.requestId === decision.requestId) {
    slot.preparing.controller.abort()
    delete slot.preparing
  }
  if (slot.prepared?.requestId === decision.requestId) slot.prepared = undefined
  retainActiveAssets(slot)
}

/** Route an incoming call/chat/bubble notice onto a browser pet slot. */
export function applyCarrierSlotNotice(input: {
  readonly slot: PetSlot
  readonly request: Parameters<PetDesktopApi['notice']>[0]
  readonly tokenField: string | undefined
  readonly armIdleLoop: (slot: PetSlot) => void
}): void {
  const { slot, request, tokenField, armIdleLoop } = input
  if (request.call !== undefined) {
    const activeCall = request.call === 'connecting' || request.call === 'connected' || request.call === 'speaking'
    slot.callSpeaking = request.call === 'speaking'
    slot.callSpeakingLevel = slot.callSpeaking ? Math.max(0.45, slot.callSpeakingLevel) : 0
    syncSpeakingVisual(slot)
    slot.panelCtrl.applyCallNotice(activeCall, request.text, request.muted)
    if (activeCall) clearIdleLoop(slot)
    if (!slot.activeCommandId) {
      const playingAction = slot.currentClipName !== undefined
        && slot.currentClipName !== slot.active?.idleName
        && slot.currentClipName !== slot.active?.speakingName
      if (!playingAction) playBaseLoop(slot)
    }
    if (!activeCall) armIdleLoop(slot)
    if (!activeCall && request.text) slot.bubbleCtrl.show(request.text, request.call === 'failed' ? 9000 : 5000, 'call')
  } else if (request.chat !== undefined) {
    slot.panelCtrl.handleChatNotice(request)
  } else {
    slot.bubbleCtrl.handleNotice(request, tokenField)
  }
}
