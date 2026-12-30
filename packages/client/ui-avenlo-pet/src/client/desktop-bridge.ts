/** Native projection of the pet owner, scoped to one Client plugin lifetime. */
import type { PetDesktopApi, PetDesktopAsset, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAsset, PetCompanionState, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { selectFeedingActionsForTreat, selectPreferredFeedingActions } from './schedule.ts'
import { watchPetWithRetry } from './watch-retry.ts'
import { createPetBridgeBubbleActionsController } from './desktop-bridge-bubble-actions.ts'
import { createPetBridgePlacementController } from './desktop-bridge-placement.ts'
import { createPetBridgeRequestController } from './desktop-bridge-requests.ts'
import { createPetBridgeSpeechController } from './desktop-bridge-speech.ts'
import { createPetBridgeTactileController } from './desktop-bridge-tactile.ts'
import { createPetBridgeTodoActionsController } from './desktop-bridge-todo-actions.ts'
import { createPetBridgeVoiceController } from './desktop-bridge-voice.ts'
import {
  buildCompanionStateCommand,
  mapWithConcurrency,
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type BridgeInteractionScope,
  type BridgeProjection,
  type LazyProjectionAssets,
  type PetBridgeHandle,
  type PetBridgeOptions,
} from './desktop-bridge-types.ts'

export type {
  PetBridgeHandle,
  PetBridgeOptions,
  PetBridgeRemote,
  PetCopyTranslate,
  PetExplainReactionInput,
  PetVoiceControl,
  PetVoiceCoordinator,
  PetVoiceCoordinatorOptions,
  PetVoiceSession,
  PetVoiceState,
  PetVoiceStopFence,
} from './desktop-bridge-types.ts'
export { createPetVoiceCoordinator } from './desktop-bridge-voice.ts'

/** Canonical identity for owner versions exposing only a single pet. */
export const LEGACY_PET_ID = 'avenlo-pet'

/**
 * Connect the owning Host session to an independent desktop pet renderer.
 * @param options Owner transport and restricted desktop API.
 * @returns The projection's teardown and watch completion.
 */
export function startPetDesktopBridge(options: PetBridgeOptions): PetBridgeHandle {
  const {
    petId, ownerToken, remote, desktop: carrier, t, failureText, actionFailedText, sessionFailedText, queryBalance,
    startChat, newSession, openSession, prefillComposer, focusSessionOnQuickChat = false,
    voice, voiceCoordinator, speech, recordSpeech, recordSpeechStream, isSilent,
    startupExpressionState, moodLabel, watchActivity, startupGreetedPets, onStartupStatus, onError, onAlive,
    currentSession, watchSession,
  } = options
  const greetedPets = startupGreetedPets ?? new Set<string>()
  const greetKey = petId ?? LEGACY_PET_ID
  const target = petId === undefined ? {} : { petId }
  const owner = ownerToken === undefined ? {} : { ownerToken }
  const preview = carrier.preview
  const desktop: PetDesktopApi = {
    open: request => carrier.open({ ...request, ...target, ...owner }),
    hide: (_petId, generation) => petId === undefined ? carrier.hide()
      : ownerToken === undefined ? carrier.hide(petId) : carrier.hide(petId, generation, ownerToken),
    ...(preview === undefined ? {} : { preview: appearance => preview({ ...appearance, ...target, ...owner }) }),
    present: appearance => carrier.present({ ...appearance, ...target, ...owner }),
    activate: request => carrier.activate({ ...request, ...target, ...owner }),
    discard: request => carrier.discard({ ...request, ...target, ...owner }),
    command: command => carrier.command({ ...command, ...target, ...owner }),
    notice: request => carrier.notice({ ...request, ...target, ...owner }),
    subscribe: listener => carrier.subscribe((event) => {
      if ((petId === undefined ? event.petId === undefined || event.petId === LEGACY_PET_ID : event.petId === petId)
        && (ownerToken === undefined ? event.ownerToken === undefined : event.ownerToken === ownerToken)) listener(event)
    }),
  }
  const isVideoMime = (mime: unknown): mime is PetAsset['mime'] => mime === 'video/webm' || mime === 'video/quicktime'
  const lifetime = new AbortController()
  const cancelled = () => lifetime.signal.aborted
  const MAX_ASSET_CACHE_ENTRIES = 64
  const MAX_ASSET_CACHE_BYTES = 48 * 1024 * 1024
  const BRIDGE_HANDSHAKE_TIMEOUT_MS = 15_000
  interface CachedAssetEntry {
    readonly revisionKey: string
    readonly promise: Promise<PetDesktopAsset>
    readonly signal: AbortSignal
    settled?: PetDesktopAsset
    bytes: number
  }
  const assetCache = new Map<string, CachedAssetEntry>()
  let assetCacheBytes = 0
  let activeAssetRevisionKey: string | undefined
  const deleteAssetCacheEntry = (key: string): boolean => {
    const existing = assetCache.get(key)
    if (existing === undefined) return false
    assetCacheBytes -= existing.bytes
    return assetCache.delete(key)
  }
  const clearAssetCache = (): void => {
    assetCache.clear()
    assetCacheBytes = 0
    activeAssetRevisionKey = undefined
  }
  const pruneAssetCache = (): void => {
    if (assetCache.size <= MAX_ASSET_CACHE_ENTRIES && assetCacheBytes <= MAX_ASSET_CACHE_BYTES) return
    for (const [key, entry] of assetCache) {
      if (assetCache.size <= MAX_ASSET_CACHE_ENTRIES && assetCacheBytes <= MAX_ASSET_CACHE_BYTES) break
      if (entry.settled === undefined && !entry.signal.aborted) continue
      deleteAssetCacheEntry(key)
    }
  }
  const evictStaleAssetRevisions = (revisionKey: string): void => {
    if (activeAssetRevisionKey === revisionKey) return
    if (activeAssetRevisionKey !== undefined) {
      for (const [key, entry] of assetCache) {
        if (entry.revisionKey !== revisionKey && (entry.settled !== undefined || entry.signal.aborted)) {
          deleteAssetCacheEntry(key)
        }
      }
    }
    activeAssetRevisionKey = revisionKey
  }
  const lazyAssetsByProjection = new WeakMap<BridgeProjection, LazyProjectionAssets>()
  const pendingLazyPrepare = new Map<string, { generation: number; revision: number; onPrepared: (ok: boolean) => void }>()
  const pendingLazyActivate = new Map<string, { generation: number; revision: number; onActivated: (ok: boolean) => void }>()
  const loadAssetCached = (
    id: string,
    version: string,
    revision: number,
    action: Pick<PetDesktopAsset, 'name' | 'role'>,
    signal: AbortSignal,
  ): Promise<PetDesktopAsset> => {
    const revisionKey = `${id}\0${version}\0${String(revision)}`
    evictStaleAssetRevisions(revisionKey)
    const cacheKey = `${revisionKey}\0${action.name}`
    const existing = assetCache.get(cacheKey)
    if (existing !== undefined) {
      if (existing.settled !== undefined) {
        assetCache.delete(cacheKey)
        assetCache.set(cacheKey, existing)
        const settled = existing.settled
        return Promise.resolve(settled.role === action.role ? settled : { ...settled, role: action.role })
      }
      if (!existing.signal.aborted) {
        assetCache.delete(cacheKey)
        assetCache.set(cacheKey, existing)
        return existing.promise.then(resolved => (
          resolved.role === action.role ? resolved : { ...resolved, role: action.role }
        ))
      }
      deleteAssetCacheEntry(cacheKey)
    }
    const promise = (async () => {
      const asset = await remote.asset(id, version, action.name, signal)
      if (!isVideoMime(asset.mime)) throw new Error('Unsupported pet video type')
      const resolved: PetDesktopAsset = {
        name: action.name,
        role: action.role,
        mime: asset.mime,
        dataBase64: asset.dataBase64,
        digest: asset.digest,
      }
      return resolved
    })()
    const entry: CachedAssetEntry = { revisionKey, signal, promise, bytes: 0 }
    assetCache.set(cacheKey, entry)
    pruneAssetCache()
    void promise.then((resolved) => {
      if (assetCache.get(cacheKey) !== entry) return
      if (entry.revisionKey !== activeAssetRevisionKey) {
        deleteAssetCacheEntry(cacheKey)
        return
      }
      const bytes = resolved.dataBase64.length * 2
      if (bytes > MAX_ASSET_CACHE_BYTES) {
        deleteAssetCacheEntry(cacheKey)
        return
      }
      entry.settled = resolved
      entry.bytes = bytes
      assetCacheBytes += bytes
      assetCache.delete(cacheKey)
      assetCache.set(cacheKey, entry)
      pruneAssetCache()
    }, () => {
      if (assetCache.get(cacheKey) === entry) deleteAssetCacheEntry(cacheKey)
    })
    return promise
  }
  const voiceParticipant = petId === undefined ? undefined : voiceCoordinator?.participant(petId)
  let view: PetView | undefined
  let projection: BridgeProjection | undefined
  let commandKey = ''
  let workKey = ''
  let behaviorKey = ''
  let edgePeekKey = ''
  let windowSupervisorKey = ''
  let lastProfileDesktopKey: string | undefined
  let desktopInteractionOverride: {
    readonly edgePeekEnabled?: boolean | undefined
    readonly windowSupervisorEnabled?: boolean | undefined
  } | undefined
  let companionState: PetCompanionState | undefined
  let companionStateKey = ''
  const readCommitted = (item: BridgeProjection): PetView | undefined => item.committed
  const matchesCommitted = (item: BridgeProjection, frame: PetView): boolean => frame.renderer.generation === item.generation
    && frame.pendingAppearance === null && frame.appearance?.id === item.id
    && frame.appearance.version === item.version && frame.appearance.revision === item.revision
  const current = (item: BridgeProjection): boolean => !cancelled() && projection === item && !item.controller.signal.aborted
    && view?.renderer.generation === item.generation
    && (view.enabled || view.pendingAppearance?.requestId === item.requestId || matchesCommitted(item, view))
  const fail = (error: unknown): void => {
    if (cancelled()) return
    onError(error)
    if (view !== undefined) {
      const cleanFailure = sanitizeNoticeText(failureText) || '...'
      void desktop.notice({ generation: view.renderer.generation, text: cleanFailure }).catch(onError)
    }
  }
  const failPreparation = (item: BridgeProjection, error: unknown): void => {
    if (!current(item) || item.activated) return
    try { fail(error) } finally {
      // The mount layer retires the Host lease and bounds retries for this pet.
      // An unconfirmed import is still resolved by the existing candidate handshake.
      if (!item.candidate) void dispose(false).catch(onError)
    }
  }

  let sleeping: boolean | undefined
  let visible: boolean | undefined
  let softSleeping = false
  let manualBubbleSleep = false
  let panicHidden = false
  let syncedPanicHidden = false
  let panicHideSeq = 0
  let lastUserInteractionAt = Date.now()
  let hasActiveVoiceCall = (): boolean => false
  let isEphemeralVoiceActive = (): boolean => false
  let syncedVoiceCallActive = false
  let notifyVoiceActivityToRenderer = (): void => {}

  const isVoiceCallIdle = (): boolean => {
    if (hasActiveVoiceCall()) return false
    const activity = voice?.()?.activity
    return activity === undefined || (activity.idle && !activity.muted && activity.stopState === 'clear')
  }

  const speechCtrl = createPetBridgeSpeechController({
    petId, ownerToken, greetKey, greetedPets, desktop, remote, t, speech,
    proactiveVoiceEnabled: options.proactiveVoiceEnabled, isSilent, startupExpressionState, moodLabel,
    onStartupStatus, currentSession, newSession, onError, lifetimeSignal: lifetime.signal, cancelled,
    getProjection: () => projection, getView: () => view, isCurrentProjection: current, matchesCommitted,
    isVisible: () => visible, isSleeping: () => sleeping, isPanicHidden: () => panicHidden,
    isFullscreenSuppressed: () => companionState?.fullscreenSuppressed === true, isVoiceCallIdle,
    hasActiveEphemeralVoice: () => isEphemeralVoiceActive(),
  })

  const todoActionsCtrl = createPetBridgeTodoActionsController({
    desktop,
    remote,
    t,
    lifetimeSignal: lifetime.signal,
    cancelled,
    onError,
  })

  const voiceCtrl = createPetBridgeVoiceController({
    petId, desktop, remote, t, sessionFailedText, lifetimeSignal: lifetime.signal,
    voice, recordSpeech, recordSpeechStream, currentSession, newSession, cancelled,
    getCurrentGeneration: () => view?.renderer.generation,
    stopSpeech: (reason) => { speechCtrl.stopSpeech(reason) },
    markChatReplySeen: (requestId, expiresAt) => { speechCtrl.markChatReplySeen(requestId, expiresAt) },
    registerTodoOptions: options => todoActionsCtrl.registerTodoOptions(options),
    presentChatReplyBubble: (gen, reqId, text, sid, actions) => {
      speechCtrl.presentChatReplyBubble(gen, reqId, text, sid, actions)
    },
    onError,
  })
  hasActiveVoiceCall = () => voiceCtrl.hasActiveCall()
  isEphemeralVoiceActive = () => voiceCtrl.hasActiveEphemeralVoice()

  const stopWatchingActivity = watchActivity?.(() => {
    speechCtrl.handleActivityChanged()
    notifyVoiceActivityToRenderer()
    if (petId === undefined && projection?.activated === true && view?.enabled === true && visible !== false) voiceCtrl.syncExternalCall()
  })

  const cancelVoiceAndWhisper = (generation?: number): void => {
    voiceCtrl.cancelEphemeralVoiceTurn(
      generation === undefined
        ? { clearBubble: false }
        : { clearBubble: voiceCtrl.hasActiveEphemeralVoice(), generation },
    )
    speechCtrl.cancelWhisper()
  }

  const handleCallEvent = async (
    event: Extract<PetDesktopEvent, { type: 'call-request' | 'call-control' }>,
  ): Promise<void> => {
    if (event.type === 'call-request') {
      voiceCtrl.cancelEphemeralVoiceTurn()
      speechCtrl.stopSpeech('voice call started')
    }
    if (petId === undefined) {
      if (event.type === 'call-request') await voiceCtrl.startCall(event)
      else await voiceCtrl.callControl(event)
    } else if (voiceParticipant === undefined) {
      await desktop.notice({ generation: event.generation, text: '多宠语音暂未接通。', call: 'failed' }).catch(onError)
    } else if (event.type === 'call-request') await voiceParticipant.join(event.generation)
    else await voiceParticipant.control(event.generation, event.action)
  }

  let interactionScope: BridgeInteractionScope = { session: currentSession?.(), since: Date.now(), controller: new AbortController() }
  let interactionWork = Promise.resolve()
  const selectedInteractionScope = (): BridgeInteractionScope => {
    const session = currentSession?.()
    if (session !== interactionScope.session) {
      interactionScope.controller.abort()
      interactionScope = { session, since: Date.now(), controller: new AbortController() }
      tactileCtrl.reset()
    }
    return interactionScope
  }
  const sleepOrdinalByGen = new Map<number, number>()
  const projectInteraction = (
    scope: BridgeInteractionScope, generation: number, submit: (session: SessionId, signal: AbortSignal) => Promise<boolean>,
  ): Promise<void> => {
    const signal = AbortSignal.any([lifetime.signal, scope.controller.signal])
    const work = interactionWork.then(async () => {
      if (selectedInteractionScope() !== scope || scope.session === undefined || signal.aborted
        || cancelled() || view?.renderer.generation !== generation) return
      await submit(scope.session, signal)
    })
    interactionWork = work.catch((error: unknown) => { if (!signal.aborted && !cancelled()) onError(error) })
    return interactionWork
  }
  const projectOptionalSessionInteraction = (
    scope: BridgeInteractionScope,
    generation: number,
    submit: (session: SessionId | null, signal: AbortSignal) => Promise<boolean>,
  ): Promise<void> => {
    const signal = AbortSignal.any([lifetime.signal, scope.controller.signal])
    const work = interactionWork.then(async () => {
      if (selectedInteractionScope() !== scope || signal.aborted || cancelled() || view?.renderer.generation !== generation) return
      await submit(scope.session ?? null, signal)
    })
    interactionWork = work.catch((error: unknown) => { if (!signal.aborted && !cancelled()) onError(error) })
    return interactionWork
  }
  const tactileCtrl = createPetBridgeTactileController({
    desktop,
    remote,
    t,
    actionFailedText,
    lifetimeSignal: lifetime.signal,
    cancelled,
    getView: () => view,
    getProjection: () => projection,
    isVisible: () => visible,
    isPanicHidden: () => panicHidden,
    isSilent,
    hasActiveCall: () => !isVoiceCallIdle(),
    hasActiveEphemeralVoice: () => voiceCtrl.hasActiveEphemeralVoice(),
    selectedInteractionScope,
    projectInteraction,
    projectOptionalSessionInteraction,
    sendEphemeralText: (generation, text, requestId, attemptId, externalSignal, opts) =>
      voiceCtrl.sendEphemeralText(generation, text, requestId, attemptId, externalSignal, opts),
    speakLocalText: (generation, text) => { speechCtrl.playLocalSpeech(generation, text, 'proactive') },
    getPetName: () => companionState?.petName?.trim() || view?.profile.name.trim() || '大肥鱼',
    onError,
  })
  const stopWatchingSession = watchSession?.(() => {
    const previousSession = interactionScope.session
    selectedInteractionScope()
    if (interactionScope.session !== previousSession) {
      voiceCtrl.cancelEphemeralVoiceTurn({
        clearBubble: voiceCtrl.hasActiveEphemeralVoice(),
        ...(view?.renderer.generation === undefined ? {} : { generation: view.renderer.generation }),
        reason: 'session-change',
      })
    }
    speechCtrl.handleSessionChanged()
  })

  const placementCtrl = createPetBridgePlacementController({
    desktop,
    remote,
    lifetimeSignal: lifetime.signal,
    cancelled,
    getView: () => view,
    getProjection: () => projection,
    isCurrentProjection: current,
    fail,
  })
  const requestCtrl = createPetBridgeRequestController({
    petId,
    ownerToken,
    desktop,
    remote,
    t,
    lifetimeSignal: lifetime.signal,
    focusSessionOnQuickChat: options.focusSessionOnQuickChat,
    cancelled,
    getView: () => view,
    getProjection: () => projection,
    isCurrentProjection: current,
    currentSession,
    watchSession,
    newSession,
    startChat,
    openSession,
    queryBalance,
    onError,
  })
  const enterManualBubbleSleep = async (item: BridgeProjection | undefined): Promise<void> => {
    if (item === undefined || !current(item) || !item.activated) return
    manualBubbleSleep = true
    if (softSleeping) return
    softSleeping = true
    speechCtrl.cancelWhisper()
    void desktop.command({ kind: 'soft-sleep', generation: item.generation, sleeping: true }).catch(onError)
    const submitSleep = remote.recordSleep
    if (submitSleep !== undefined) {
      const scope = selectedInteractionScope()
      const nextOrdinal = (sleepOrdinalByGen.get(item.generation) ?? 0) + 1
      sleepOrdinalByGen.set(item.generation, nextOrdinal)
      await projectOptionalSessionInteraction(scope, item.generation, (session, signal) =>
        submitSleep(session, item.generation, nextOrdinal, true, signal))
    }
  }
  const bubbleActionsCtrl = createPetBridgeBubbleActionsController({
    petId, fallbackPetId: LEGACY_PET_ID, desktop, remote, t, lifetimeSignal: lifetime.signal,
    focusSessionOnQuickChat, cancelled, currentSession, openSession, prefillComposer,
    selectedInteractionScope, todoActionsCtrl, speechCtrl, tactileCtrl, voiceCtrl, requestCtrl,
    handleCallEvent, enterManualBubbleSleep, onError,
  })
  const cancelProjection = (): void => {
    requestCtrl.cancelAll()
    voiceCtrl.cancelEphemeralVoiceTurn()
    speechCtrl.stopSpeech('pet projection retired')
    const old = projection
    for (const pending of pendingLazyPrepare.values()) pending.onPrepared(false)
    pendingLazyPrepare.clear()
    for (const pending of pendingLazyActivate.values()) pending.onActivated(false)
    pendingLazyActivate.clear()
    if (old?.sent && !old.activated && !old.activationRequested && !old.rejected) {
      void desktop.discard({ generation: old.generation, requestId: old.requestId, appearanceRevision: old.revision }).catch(onError)
    }
    clearTimeout(old?.handshakeTimer)
    clearTimeout(old?.startupTimer)
    old?.controller.abort(); projection = undefined
    clearAssetCache()
    commandKey = ''; workKey = ''; behaviorKey = ''; edgePeekKey = ''; windowSupervisorKey = ''; companionStateKey = ''
    syncedVoiceCallActive = false; syncedPanicHidden = false
    sleeping = undefined; visible = undefined; softSleeping = false; manualBubbleSleep = false
    placementCtrl.reset()
  }
  const markReady = async (item: BridgeProjection, confirmed: PetView): Promise<void> => {
    const sessionId = confirmed.boundSessionId
    const activatedAt = item.activatedAt
    if (!current(item) || activatedAt === undefined || !matchesCommitted(item, confirmed) || item.readySession === sessionId) return
    item.readySession = sessionId
    const startedAt = Date.now()
    try {
      const readyView = await remote.rendererReady(null, item.generation, lifetime.signal)
      speechCtrl.handleReadyStartupGreeting(item, confirmed, readyView.startupGreeting, startedAt)
    }
    catch (error) { if (!cancelled() && view?.renderer.generation === item.generation) { item.readySession = undefined; fail(error) } }
  }
  const decision = (item: BridgeProjection) => ({
    generation: item.generation,
    requestId: item.requestId,
    appearanceRevision: item.revision,
  })
  const armHandshakeWatchdog = (item: BridgeProjection): void => {
    clearTimeout(item.handshakeTimer); item.handshakeTimer = undefined
    if (!current(item) || item.activated || item.rejected) return
    item.handshakeTimer = setTimeout(() => {
      item.handshakeTimer = undefined
      if (!current(item) || item.activated || item.rejected) return
      const err = new Error('Pet renderer handshake timed out')
      if (item.candidate) {
        void remote.confirmAppearance(item.requestId, false, err.message, lifetime.signal).catch(onError)
        void discard(item).catch(onError)
      }
      failPreparation(item, err)
    }, BRIDGE_HANDSHAKE_TIMEOUT_MS)
  }
  const requestActivation = (item: BridgeProjection, confirmed: PetView): void => {
    if (!current(item) || !item.prepared || item.rejected || !matchesCommitted(item, confirmed)) return
    item.committed = confirmed
    item.candidate = false
    if (item.activationRequested) return
    // The request may synchronously produce its receipt; install the guard first.
    item.activationRequested = true
    armHandshakeWatchdog(item)
    void desktop.activate(decision(item)).catch((error: unknown) => { failPreparation(item, error) })
  }
  const discard = async (item: BridgeProjection): Promise<void> => {
    item.rejected = true
    await desktop.discard(decision(item))
  }
  const syncBehavior = (): void => {
    const item = projection, profile = view?.profile
    if (item === undefined || !current(item) || !item.activated || profile === undefined) return
    const key = JSON.stringify([profile.frequency, profile.physics, profile.clickSound, profile.notifications,
      profile.lockScreen, profile.tray, profile.fixed,
      profile.anchor, profile.offsetX, profile.offsetY])
    if (key === behaviorKey) return
    behaviorKey = key
    void desktop.command({
      kind: 'behavior', generation: item.generation, frequency: profile.frequency, physics: profile.physics,
      switches: {
        clickSound: profile.clickSound, notifications: profile.notifications, lockScreen: profile.lockScreen,
        tray: profile.tray,
      },
      fixed: profile.fixed, home: { anchor: profile.anchor, offsetX: profile.offsetX, offsetY: profile.offsetY },
    })
      .catch((error: unknown) => { if (current(item)) fail(error) })
  }
  const syncDesktopInteraction = (): void => {
    const item = projection, profile = view?.profile
    if (item === undefined || !current(item) || !item.activated || profile === undefined) return
    const edgePeekEnabled = desktopInteractionOverride?.edgePeekEnabled
      ?? (profile.desktopInteraction?.edgePeekEnabled === true)
    const windowSupervisorEnabled = desktopInteractionOverride?.windowSupervisorEnabled
      ?? (profile.desktopInteraction?.windowSupervisorEnabled === true)
    const nextEdgePeekKey = String(edgePeekEnabled)
    if (nextEdgePeekKey !== edgePeekKey) {
      edgePeekKey = nextEdgePeekKey
      void desktop.command({ kind: 'edge-peek', generation: item.generation, enabled: edgePeekEnabled })
        .catch((error: unknown) => { if (current(item)) fail(error) })
    }
    const nextSupervisorKey = String(windowSupervisorEnabled)
    if (nextSupervisorKey !== windowSupervisorKey) {
      windowSupervisorKey = nextSupervisorKey
      void desktop.command({ kind: 'window-supervisor', generation: item.generation, enabled: windowSupervisorEnabled })
        .catch((error: unknown) => { if (current(item)) fail(error) })
    }
  }
  const syncWork = (): void => {
    const item = projection, work = view?.work
    if (item === undefined || !current(item) || !item.activated || work === undefined) return
    const workSessions = view?.workSessions
    const key = JSON.stringify([work.state, work.task ?? '', workSessions ?? []])
    if (key === workKey) return
    workKey = key
    void desktop.command({
      kind: 'work',
      generation: item.generation,
      state: work.state,
      ...(work.task === null ? {} : { task: work.task }),
      ...(workSessions === undefined || workSessions.length === 0 ? {} : { sessions: workSessions }),
    }).catch((error: unknown) => { if (current(item)) fail(error) })
  }
  const syncCompanionState = (): void => {
    const item = projection
    if (item === undefined || !current(item) || !item.activated) return
    const voiceCallActive = !isVoiceCallIdle()
    if (companionState === undefined && !voiceCallActive && !syncedVoiceCallActive) return
    const baseState: PetCompanionState = companionState ?? {}
    const petName = baseState.petName?.trim() || view?.profile.name.trim() || undefined
    const payloadState: PetCompanionState = {
      ...baseState,
      ...(petName === undefined ? {} : { petName }),
      ...(voiceCallActive || syncedVoiceCallActive ? { voiceCallActive } : {}),
    }
    const key = JSON.stringify(payloadState)
    if (key === companionStateKey) return
    const prevSyncedVoiceCallActive = syncedVoiceCallActive
    companionStateKey = key; syncedVoiceCallActive = voiceCallActive
    void desktop.command(buildCompanionStateCommand(item.generation, payloadState)).catch((error: unknown) => {
      if (companionStateKey === key) { companionStateKey = ''; syncedVoiceCallActive = prevSyncedVoiceCallActive || voiceCallActive }
      if (current(item)) fail(error)
    })
  }
  notifyVoiceActivityToRenderer = () => { syncCompanionState() }
  const syncPanicHidden = (force = false): void => {
    const item = projection
    if (cancelled() || item === undefined || !current(item) || !item.activated) return
    if (!force && panicHidden === syncedPanicHidden) return
    const hidden = panicHidden
    const seq = ++panicHideSeq
    syncedPanicHidden = hidden
    void desktop.command({ kind: 'panic-hide', generation: item.generation, hidden }).catch((error: unknown) => {
      if (!current(item) || seq !== panicHideSeq) return
      if (syncedPanicHidden === hidden) syncedPanicHidden = !hidden
      onError(error)
    })
  }
  const ensureLazyActionLoaded = (item: BridgeProjection, actionName: string): Promise<boolean> => {
    const lazy = lazyAssetsByProjection.get(item)
    if (lazy === undefined || lazy.loaded.has(actionName)) return Promise.resolve(true)
    const actionMeta = lazy.actionsByName.get(actionName)
    if (actionMeta === undefined) return Promise.resolve(false)
    const hydrate = async (): Promise<boolean> => {
      if (!current(item)) return false
      if (lazy.loaded.has(actionName)) return true
      let lazyRequestId: string | undefined
      const lazyAbort = new AbortController()
      const lazySignal = AbortSignal.any([item.controller.signal, lazyAbort.signal])
      const lazyState = { settled: false, preparedFailed: false, presentStarted: false, presentRejected: false }
      let resolveCompletion!: (ok: boolean) => void
      const completion = new Promise<boolean>((resolve) => { resolveCompletion = resolve })
      const finish = (ok: boolean): void => {
        if (lazyState.settled) return
        lazyState.settled = true
        clearTimeout(lazyTimer)
        if (!ok && !lazyAbort.signal.aborted) lazyAbort.abort(new Error('lazy action timed out or cancelled'))
        resolveCompletion(ok)
      }
      const lazyTimer = setTimeout(() => { finish(false) }, BRIDGE_HANDSHAKE_TIMEOUT_MS)
      let ok = false
      try {
        let asset: PetDesktopAsset | undefined
        try {
          asset = await Promise.race([
            loadAssetCached(item.id, item.version, item.revision, actionMeta, lazySignal),
            completion.then(() => undefined),
          ])
        } catch (error: unknown) {
          reportOptionalBridgeFailure('lazy asset load failed', error, lazySignal); return false
        }
        if (asset === undefined || lazyState.settled || !current(item)) return false
        lazy.loaded.set(actionName, asset)
        const requestId = `lazy:${String(item.revision)}:${String(++lazy.lazySeq)}`
        lazyRequestId = requestId
        pendingLazyPrepare.set(requestId, {
          generation: item.generation, revision: item.revision,
          onPrepared: (preparedOk) => {
            if (!preparedOk || !current(item)) {
              if (!preparedOk) lazyState.preparedFailed = true
              pendingLazyActivate.delete(requestId); finish(false); return
            }
            void desktop.activate({ generation: item.generation, requestId, appearanceRevision: item.revision })
              .catch((error: unknown) => {
                pendingLazyActivate.delete(requestId); finish(false)
                if (current(item)) onError(error)
              })
          },
        })
        pendingLazyActivate.set(requestId, {
          generation: item.generation, revision: item.revision,
          onActivated: (activatedOk) => { finish(activatedOk && current(item)) },
        })
        lazyState.presentStarted = true
        void desktop.present({
          ...lazy.header, requestId, assets: [...lazy.loaded.values()],
          catalog: { actions: lazy.catalog.actions, scheduler: lazy.catalog.scheduler },
        }).catch((error: unknown) => {
          lazyState.presentRejected = true
          reportOptionalBridgeFailure('lazy present failed', error, lazySignal)
          finish(false)
        })
        ok = await completion
        return ok
      } finally {
        finish(false)
        if (lazyRequestId !== undefined) {
          pendingLazyPrepare.delete(lazyRequestId); pendingLazyActivate.delete(lazyRequestId)
          if (!ok && lazyState.presentStarted && !lazyState.presentRejected && !lazyState.preparedFailed) {
            void desktop.discard({ generation: item.generation, requestId: lazyRequestId, appearanceRevision: item.revision })
              .catch((error: unknown) => { reportOptionalBridgeFailure('lazy discard failed', error, item.controller.signal) })
          }
        }
        if (!ok) lazy.loaded.delete(actionName)
      }
    }
    const run = lazy.syncChain.then(hydrate, hydrate)
    lazy.syncChain = run.then(() => undefined, () => undefined)
    return run
  }
  const syncCommand = (): void => {
    const item = projection, command = view?.command, appearance = view?.appearance
    if (item === undefined || !current(item) || !item.activated || !view?.renderer.ready
      || command == null || appearance == null || view.pendingAppearance !== null) return
    if (command.rendererGeneration !== item.generation || command.appearanceRevision !== appearance.revision) return
    const stopping = command.cancelRequestedAt !== undefined || command.status === 'cancelled'
    const key = `${command.commandId}:${stopping ? 'stop' : 'play'}`
    if (key === commandKey || (!stopping && command.status !== 'accepted')) return
    commandKey = key
    const identity = {
      petId: command.petId, sessionId: command.sessionId, playbackId: command.playbackId,
      commandId: command.commandId, appearanceRevision: command.appearanceRevision, rendererGeneration: command.rendererGeneration,
    }
    const message = stopping
      ? { kind: 'stop' as const, generation: item.generation, commandId: command.commandId }
      : { kind: 'play' as const, generation: item.generation, identity, appearanceId: appearance.id, appearanceVersion: appearance.version, name: command.name }
    if (!stopping) {
      const lazy = lazyAssetsByProjection.get(item)
      if (lazy !== undefined && !lazy.loaded.has(command.name) && lazy.actionsByName.has(command.name)) {
        void ensureLazyActionLoaded(item, command.name)
          .then((ready) => {
            if (!current(item) || commandKey !== key) return
            if (!ready) {
              commandKey = ''
              void remote.report({ ...identity, status: 'failed', reason: 'lazy-asset-unavailable' }, lifetime.signal)
                .catch((error: unknown) => { if (current(item)) onError(error) })
              return
            }
            return desktop.command(message)
          })
          .catch((error: unknown) => { if (commandKey === key) commandKey = ''; if (current(item)) fail(error) })
        return
      }
    }
    void desktop.command(message).catch((error: unknown) => { if (current(item)) fail(error) })
  }
  const presentIfReady = (item: BridgeProjection): void => {
    if (!current(item) || !item.nativeReady || item.packet === undefined || item.sent) return
    item.sent = true
    armHandshakeWatchdog(item)
    void desktop.present(item.packet).then(() => {
      delete item.packet
      if (current(item) && !item.prepared && !item.confirming && !item.activated && !item.rejected) armHandshakeWatchdog(item)
    }).catch(async (error: unknown) => {
      delete item.packet
      if (!current(item)) return
      if (item.candidate) {
        await remote.confirmAppearance(
          item.requestId, false, error instanceof Error ? error.message : 'Native preparation failed', lifetime.signal,
        )
      }
      failPreparation(item, error)
    }).catch((error: unknown) => { failPreparation(item, error) })
  }
  const reconcile = (frame: PetView): void => {
    if ((view !== undefined && view.renderer.generation !== frame.renderer.generation) || !frame.enabled
      || frame.pendingAppearance !== null) {
      sleeping = undefined; visible = undefined; speechCtrl.cancelWhisper()
    }
    if (voiceParticipant !== undefined && view !== undefined && view.renderer.generation !== frame.renderer.generation) {
      voiceParticipant.suspend(view.renderer.generation)
    }
    view = frame
    const nextProfileDesktopKey = JSON.stringify(frame.profile.desktopInteraction ?? null)
    if (lastProfileDesktopKey !== undefined && nextProfileDesktopKey !== lastProfileDesktopKey) {
      desktopInteractionOverride = undefined
    }
    lastProfileDesktopKey = nextProfileDesktopKey
    if (projection !== undefined) speechCtrl.offerStartupGreeting(projection, frame)
    speechCtrl.scheduleAutomatic(frame)
    placementCtrl.bumpPlacementRevision(frame.revision)
    const appearance = frame.pendingAppearance ?? frame.appearance
    const discardedCommit = projection?.rejected === true && matchesCommitted(projection, frame)
    if (discardedCommit) cancelProjection()
    // A committed frame may precede the confirm response, including while disabled.
    // Keep the prepared native candidate until its activation receipt arrives.
    const existing = projection
    if (existing !== undefined && matchesCommitted(existing, frame)) {
      existing.key = `${frame.renderer.generation}:resume:${existing.revision}:${existing.id}:${existing.version}:${existing.revision}`
      existing.committed = frame
      existing.candidate = false
      requestActivation(existing, frame)
      if (existing.activated) void markReady(existing, frame)
      placementCtrl.syncPlacement()
      syncCommand()
      syncWork()
      syncBehavior()
      syncDesktopInteraction()
      syncCompanionState()
      return
    }
    if ((!frame.enabled && frame.pendingAppearance === null && !discardedCommit) || appearance === null) {
      const previousGeneration = projection?.generation
      const hadProjection = previousGeneration !== undefined
      if (hadProjection) void (voiceParticipant?.leave() ?? voiceCtrl.disposeCall()).catch(onError)
      cancelProjection()
      if (hadProjection) void desktop.hide(undefined, previousGeneration).catch(fail)
      return
    }
    const requestId = frame.pendingAppearance?.requestId ?? `resume:${appearance.revision}`
    const key = `${frame.renderer.generation}:${requestId}:${appearance.id}:${appearance.version}:${appearance.revision}`
    if (projection?.key === key) {
      placementCtrl.syncPlacement()
      syncCommand()
      return
    }
    cancelProjection()
    const placement = placementCtrl.requestedBounds(frame)
    const item: BridgeProjection = {
      key, generation: frame.renderer.generation, requestId, id: appearance.id, version: appearance.version, revision: appearance.revision,
      candidate: frame.pendingAppearance !== null, controller: new AbortController(), nativeReady: false, sent: false,
      prepared: false, confirming: false, readySession: undefined,
      activationRequested: false, activated: false, rejected: false,
      ...(frame.pendingAppearance === null ? { committed: frame } : {}),
    }
    projection = item
    armHandshakeWatchdog(item)
    syncWork()
    syncBehavior()
    syncDesktopInteraction()
    void (async () => {
      try {
        placementCtrl.setAppliedPlacementKey(placementCtrl.requestedKey(frame))
        const nextHomeKey = placementCtrl.homeKey(frame)
        const currentAppliedHome = placementCtrl.appliedHomeKey()
        const home = currentAppliedHome !== undefined && currentAppliedHome !== nextHomeKey
          ? { anchor: frame.profile.anchor, offsetX: frame.profile.offsetX, offsetY: frame.profile.offsetY } : undefined
        const opened = await desktop.open({
          generation: item.generation, bounds: placement, visible: frame.enabled,
          sizePercent: frame.profile.sizePercent, displayHint: frame.placement, ...(home === undefined ? {} : { home }),
        })
        if (!current(item)) return
        placementCtrl.setAppliedHomeKey(nextHomeKey)
        if (opened.generation !== item.generation) throw new Error('Native pet generation mismatch')
        const catalog = await remote.catalog(item.id, item.version, item.controller.signal)
        if (!current(item)) return
        item.feedingActions = new Set(selectPreferredFeedingActions(catalog.actions).map(action => action.name))
        item.drinkActions = new Set(selectFeedingActionsForTreat(catalog.actions, 'drink').map(action => action.name))
        const loadAsset = (action: Pick<PetDesktopAsset, 'name' | 'role'>): Promise<PetDesktopAsset> =>
          loadAssetCached(item.id, item.version, item.revision, action, item.controller.signal)
            .then((asset) => { if (current(item) && !item.sent) armHandshakeWatchdog(item); return asset })
        const header = {
          generation: item.generation, requestId: item.requestId, appearanceId: item.id,
          appearanceVersion: item.version, appearanceRevision: item.revision,
        }
        if (!item.candidate && desktop.preview === undefined && appearance.actions.length > 1) {
          const idleAction = appearance.actions.find(action => action.role === 'idle') ?? appearance.actions[0]
          const initialAssets = idleAction === undefined ? [] : [await loadAsset(idleAction)]
          if (!current(item)) return
          lazyAssetsByProjection.set(item, {
            header,
            catalog,
            actionsByName: new Map(appearance.actions.map(action => [action.name, action])),
            loaded: new Map(initialAssets.map(asset => [asset.name, asset])),
            lazySeq: 0,
            syncChain: Promise.resolve(),
          })
          item.packet = { ...header, assets: initialAssets, catalog: { actions: catalog.actions, scheduler: catalog.scheduler } }
          presentIfReady(item)
          return
        }
        let idleAsset: PetDesktopAsset | undefined
        if (!item.candidate && frame.enabled && desktop.preview !== undefined && appearance.actions.length > 1) {
          const idle = catalog.actions.find(action => action.role === 'idle')
          if (idle === undefined || !appearance.actions.some(action => action.name === idle.name && action.role === 'idle')) {
            throw new Error('Missing pet idle asset')
          }
          idleAsset = await loadAsset(idle)
          if (!current(item)) return
          await desktop.preview({ ...header, assets: [idleAsset], catalog: { actions: [idle], scheduler: catalog.scheduler } })
        }
        const assets = await mapWithConcurrency(appearance.actions, 4, (action) => {
          if (!current(item)) throw new Error('Stale pet appearance preparation')
          return idleAsset?.name === action.name ? Promise.resolve(idleAsset) : loadAsset(action)
        })
        if (!current(item)) return
        item.packet = { ...header, assets, catalog: { actions: catalog.actions, scheduler: catalog.scheduler } }
        presentIfReady(item)
      } catch (error) {
        if (!current(item)) return
        if (item.candidate) {
          try {
            await remote.confirmAppearance(
              item.requestId, false, error instanceof Error ? error.message : 'Asset preparation failed', lifetime.signal,
            )
          }
          catch (confirmationError) { if (current(item)) fail(confirmationError) }
        }
        failPreparation(item, error)
      }
    })()
  }

  const handleEvent = async (event: PetDesktopEvent): Promise<void> => {
    const item = projection, frame = view
    if (cancelled() || frame === undefined || event.generation !== frame.renderer.generation) return
    if (item !== undefined) {
      switch (event.type) {
        case 'action-request': case 'hide-request': case 'whisper-request':
        case 'call-control': case 'global-voice-toggle': case 'drop-files':
        case 'balance-request': case 'todo-request': case 'todo-cancel':
        case 'panic-toggle':
          lastUserInteractionAt = Date.now()
          speechCtrl.cancelStartupForInteraction(item)
          if (event.type === 'hide-request' || event.type === 'global-voice-toggle') {
            speechCtrl.stopSpeech('user interaction')
          }
          break
        case 'stop-request': case 'input-request': case 'call-request':
        case 'bubble-action':
          lastUserInteractionAt = Date.now()
          speechCtrl.cancelStartupForInteraction(item)
          speechCtrl.stopSpeech('user interaction')
          break
        case 'feeding':
          lastUserInteractionAt = Date.now()
          break
        case 'gesture':
          lastUserInteractionAt = Date.now()
          if (event.kind === 'tail-slap' || event.kind === 'poke') {
            speechCtrl.cancelStartupForInteraction(item)
            speechCtrl.stopSpeech('user interaction')
          }
          break
        case 'ptt-voice':
          lastUserInteractionAt = Date.now()
          speechCtrl.cancelStartupForInteraction(item)
          if (event.active) speechCtrl.stopSpeech('push-to-talk')
          break
        case 'sleep-state':
          if (event.sleeping || event.interactionId !== undefined) {
            speechCtrl.cancelStartupForInteraction(item)
            speechCtrl.stopSpeech('sleep interaction')
          }
          if (event.interactionId !== undefined || (!event.sleeping && (softSleeping || manualBubbleSleep))) {
            lastUserInteractionAt = Date.now()
          }
          break
        case 'visibility-state':
          if (!event.visible) speechCtrl.cancelStartupForInteraction(item)
          break
        case 'activated': case 'asset-ack': case 'closed': case 'placement':
        case 'prepared': case 'ready': case 'receipt': case 'reminder-receipt':
          break
      }
    }
    if (event.type === 'asset-ack') {
      if (item !== undefined && current(item) && !item.activated && !item.rejected
        && event.requestId === item.requestId && event.appearanceRevision === item.revision) {
        armHandshakeWatchdog(item)
      }
      return
    }
    if (event.type === 'panic-toggle') {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('avenlo:panic-toggle'))
      return
    }
    if (event.type === 'sleep-state') {
      sleeping = event.sleeping
      if (!event.sleeping && (softSleeping || manualBubbleSleep)) {
        softSleeping = false
        manualBubbleSleep = false
        options.onSoftSleepWake?.()
      }
      if (sleeping) cancelVoiceAndWhisper(event.generation)
      if (item !== undefined) speechCtrl.offerStartupGreeting(item, frame)
      const submit = remote.recordSleep
      const { interactionId, interactionStartedAt } = event
      if (submit !== undefined && interactionId !== undefined && interactionStartedAt !== undefined) {
        const nextOrdinal = Math.max((sleepOrdinalByGen.get(event.generation) ?? 0) + 1, interactionId)
        sleepOrdinalByGen.set(event.generation, nextOrdinal)
        const scope = selectedInteractionScope()
        if (interactionStartedAt > scope.since) {
          await projectOptionalSessionInteraction(scope, event.generation, (session, signal) =>
            submit(session, event.generation, nextOrdinal, event.sleeping, signal))
        }
      }
      return
    }
    if (event.type === 'visibility-state') {
      visible = event.visible
      if (!visible) {
        speechCtrl.stopSpeech('pet hidden')
        cancelVoiceAndWhisper(event.generation)
        requestCtrl.cancelBalance()
      }
      if (item !== undefined) speechCtrl.offerStartupGreeting(item, frame)
      return
    }
    if (event.type === 'whisper-request') { speechCtrl.requestWhisper(event); return }
    if (event.type === 'ready') {
      if (item !== undefined && current(item)) { item.nativeReady = true; presentIfReady(item) }
      return
    }
    if (event.type === 'prepared') {
      const pendingPrepare = pendingLazyPrepare.get(event.requestId)
      if (
        pendingPrepare !== undefined
        && pendingPrepare.generation === event.generation
        && pendingPrepare.revision === event.appearanceRevision
      ) {
        pendingLazyPrepare.delete(event.requestId)
        pendingPrepare.onPrepared(event.ok)
        return
      }
      if (item === undefined || !current(item) || !item.sent || item.confirming || item.prepared || item.rejected
        || event.requestId !== item.requestId || event.appearanceRevision !== item.revision) return
      clearTimeout(item.handshakeTimer); item.handshakeTimer = undefined
      item.confirming = true
      item.prepared = event.ok
      if (!event.ok) {
        // A failed native preparation already retired the candidate in the document and broker.
        // Sending discard again would reject and prevent the authoritative Host failure confirmation.
        item.rejected = true
        if (item.candidate) await remote.confirmAppearance(item.requestId, false, event.reason ?? '', lifetime.signal)
        else failPreparation(item, new Error(event.reason ?? 'Installed pet preparation failed'))
        // 素材级失败由桌宠文档就地提示，Host 保留原形象；不是载体连接故障。
        return
      }
      if (item.committed !== undefined) { requestActivation(item, item.committed); return }
      try {
        const confirmed = await remote.confirmAppearance(item.requestId, true, '', lifetime.signal)
        if (!current(item)) return
        if (!matchesCommitted(item, confirmed)) throw new Error('Host did not confirm the prepared appearance')
        requestActivation(item, confirmed)
      } catch (error) {
        if (!current(item)) return
        // A transport failure does not undo an authoritative committed watch frame.
        const committed = readCommitted(item)
        if (committed !== undefined) requestActivation(item, committed)
        else {
          try {
            await discard(item)
          } catch (discardError) {
            console.debug('[ui-avenlo-pet] discard skipped after confirm error:', discardError)
          }
          fail(error)
        }
      }
      return
    }
    if (event.type === 'activated') {
      const pendingActivate = pendingLazyActivate.get(event.requestId)
      if (
        pendingActivate !== undefined
        && pendingActivate.generation === event.generation
        && pendingActivate.revision === event.appearanceRevision
      ) {
        pendingLazyActivate.delete(event.requestId)
        pendingActivate.onActivated(true)
        return
      }
      if (item === undefined || !current(item) || item.rejected || !item.activationRequested || item.activated
        || event.requestId !== item.requestId || event.appearanceRevision !== item.revision || item.committed === undefined) return
      item.activated = true
      item.activatedAt = Date.now()
      clearTimeout(item.handshakeTimer); item.handshakeTimer = undefined
      syncedPanicHidden = false
      syncPanicHidden()
      placementCtrl.syncPlacement()
      await markReady(item, item.committed)
      if (!current(item)) return
      if (item.readySession === item.committed.boundSessionId) {
        if (item.committed.enabled) {
          voiceParticipant?.present?.(event.generation)
          if (petId === undefined && visible !== false) voiceCtrl.syncExternalCall()
        }
        voiceParticipant?.resume(event.generation)
      }
      if (!item.committed.enabled) await desktop.hide(undefined, item.generation)
      syncCommand()
      workKey = ''
      behaviorKey = ''
      edgePeekKey = ''
      windowSupervisorKey = ''
      companionStateKey = ''
      syncedVoiceCallActive = false
      syncWork()
      syncBehavior()
      syncDesktopInteraction()
      syncCompanionState()
      onAlive?.()
      return
    }
    if (event.type === 'closed') {
      sleeping = true; visible = false; speechCtrl.cancelWhisper()
      void (voiceParticipant?.leave(event.generation) ?? voiceCtrl.disposeCall()).catch(onError)
      cancelProjection()
      try { await remote.rendererDetached(event.generation, lifetime.signal) }
      catch (error) { if (!cancelled()) { fail(error); void dispose(false).catch(onError) } }
      return
    }
    if (event.type === 'receipt') {
      if ((petId === undefined || event.report.petId === petId) && event.report.rendererGeneration === event.generation) {
        const result = await remote.report(event.report, lifetime.signal)
        if (result === 'ok' && event.report.status === 'ended') {
          await tactileCtrl.onPlaybackEndedReceipt(event.report.playbackId)
        }
      }
      return
    }
    if (event.type === 'placement') {
      await placementCtrl.handleNativePlacement(event)
      return
    }
    if (event.type === 'hide-request') {
      const previousVisible = visible
      const hideGeneration = event.generation
      const isStillHidden = (): boolean => visible === false
      visible = false
      cancelVoiceAndWhisper(hideGeneration)
      void (voiceParticipant?.leave(hideGeneration) ?? voiceCtrl.disposeCall()).catch(onError)
      try {
        await remote.configure({ enabled: false }, frame.revision, lifetime.signal)
      } catch (error) {
        if (!cancelled() && projection?.generation === hideGeneration && isStillHidden()) {
          visible = previousVisible
        }
        throw error
      }
      return
    }
    if (event.type === 'stop-request') {
      speechCtrl.stopSpeech('user stop')
      voiceCtrl.cancelEphemeralVoiceTurn({ clearBubble: voiceCtrl.hasActiveEphemeralVoice(), generation: event.generation })
      await remote.stop(lifetime.signal)
      return
    }
    if (event.type === 'todo-cancel') {
      requestCtrl.handleTodoCancel(event)
      return
    }
    if (event.type === 'todo-request') {
      await requestCtrl.handleTodoRequest(event)
      return
    }
    if (event.type === 'balance-request') {
      await requestCtrl.handleBalanceRequest(event)
      return
    }
    if (event.type === 'gesture') {
      await tactileCtrl.handleGesture(event)
      return
    }
    if (event.type === 'feeding') {
      await tactileCtrl.handleFeeding(event)
      return
    }
    if (event.type === 'ptt-voice') {
      await voiceCtrl.togglePushToTalk(event.generation, event.active, 'hold')
      return
    }
    if (event.type === 'global-voice-toggle') {
      if (panicHidden || visible === false || sleeping === true || isSilent?.() === true || !frame.enabled) return
      await voiceCtrl.toggleVoiceReplyFromPrompt(
        event.generation,
        'global voice hotkey toggled',
        '正在听你说，再按一次快捷键发送…',
      )
      return
    }
    if (event.type === 'drop-files') {
      await requestCtrl.handleDropFiles(event)
      return
    }
    if (event.type === 'bubble-action') {
      await bubbleActionsCtrl.handleBubbleAction(event, item)
      return
    }
    if (event.type === 'action-request') {
      if (item !== undefined && current(item) && lazyAssetsByProjection.get(item)?.actionsByName.has(event.name)) {
        void ensureLazyActionLoaded(item, event.name).catch((error: unknown) => {
          reportOptionalBridgeFailure('lazy action prefetch failed', error, item.controller.signal)
        })
      }
      await tactileCtrl.playRequestedAction(event.name, event.generation)
      return
    }
    if (event.type === 'call-request' || event.type === 'call-control') {
      await handleCallEvent(event)
      return
    }
    if (event.type !== 'input-request') return
    voiceCtrl.cancelEphemeralVoiceTurn()
    const maybeRemote: { readonly sendInput?: unknown } = remote
    if (maybeRemote.sendInput !== undefined || remote.sendEphemeralChat !== undefined) {
      await voiceCtrl.sendEphemeralText(event.generation, event.text, event.requestId, event.attemptId)
      return
    }
    await requestCtrl.handleLegacyInputRequest(event)
  }

  // Register before opening: a fast native document may report ready synchronously.
  const unsubscribe = desktop.subscribe((event) => {
    void handleEvent(event).catch((error: unknown) => { if (event.generation === view?.renderer.generation) fail(error) })
  })
  let disposal: Promise<void> | undefined
  let skippedLeaseGeneration: number | undefined
  const dispose = (detachLease: boolean, onLeaseReleaseFailure?: (generation: number) => void): Promise<void> => {
    if (disposal !== undefined) return disposal
    const generation = view?.renderer.generation
    if (!detachLease) skippedLeaseGeneration = generation
    disposal = Promise.resolve().then(async () => {
      const errors: unknown[] = []
      const recordFailure = (error: unknown) => {
        errors.push(error)
        try { onError(error) } catch (observerError) { errors.push(observerError) }
      }
      await voiceCtrl.disposeCall()
      try { await voiceParticipant?.leave() } catch (error) { recordFailure(error) }
      if (detachLease && generation !== undefined) {
        const cleanup = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Pet renderer lease cleanup timed out')
            cleanup.abort(error)
            reject(error)
          }, 3000)
        })
        try { await Promise.race([remote.rendererDetached(generation, cleanup.signal), timeout]) }
        catch (error) {
          if (onLeaseReleaseFailure === undefined) recordFailure(error)
          else {
            try { onLeaseReleaseFailure(generation) }
            catch (callbackError) { recordFailure(callbackError) }
          }
        }
        finally { clearTimeout(timer) }
      }
      try { if (generation !== undefined || ownerToken === undefined) await desktop.hide(undefined, generation) }
      catch (error) { recordFailure(error) }
      finally {
        try { unsubscribe() }
        catch (error) { recordFailure(error) }
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, 'Pet bridge teardown failed')
    })
    stopWatchingSession?.()
    stopWatchingActivity?.()
    voiceCtrl.cancelEphemeralVoiceTurn()
    todoActionsCtrl.clear()
    speechCtrl.dispose()
    lifetime.abort()
    cancelProjection()
    return disposal
  }
  const done = (async () => {
    let watchFailure: unknown
    try {
      for await (const frame of watchPetWithRetry(signal => remote.watch(signal), lifetime.signal, 'Pet owner watch ended unexpectedly')) {
        if (cancelled()) break
        reconcile(frame)
      }
    } catch (error) { watchFailure = error }
    if (!cancelled()) {
      try { fail(watchFailure ?? new Error('Pet owner watch ended unexpectedly')) }
      finally {
        // The owner has withdrawn its stream; do not attempt another owner RPC.
        // Share teardown with dispose so a later Client unload cannot repeat it.
        try { await dispose(false) }
        catch (error) { onError(error) }
      }
    } else if (disposal !== undefined) await disposal.catch(onError)
  })()

  return {
    done,
    dispose: (onLeaseReleaseFailure) => {
      if (skippedLeaseGeneration !== undefined) onLeaseReleaseFailure?.(skippedLeaseGeneration)
      return dispose(true, onLeaseReleaseFailure)
    },
    setSoftSleep(nextSleeping) {
      const item = projection
      if (cancelled() || item === undefined || !current(item) || !item.activated) return
      if (!nextSleeping && manualBubbleSleep) return
      if (nextSleeping === softSleeping) return
      softSleeping = nextSleeping
      if (nextSleeping) speechCtrl.cancelWhisper()
      void desktop.command({ kind: 'soft-sleep', generation: item.generation, sleeping: nextSleeping }).catch(onError)
    },
    isManualSleeping() {
      return manualBubbleSleep
    },
    setPanicHidden(hidden) {
      panicHidden = hidden
      const item = projection
      if (hidden) {
        cancelVoiceAndWhisper(item?.generation)
        speechCtrl.stopSpeech('panic silence')
      }
      syncPanicHidden(true)
    },
    setCompanionState(nextState) {
      companionState = nextState
      syncCompanionState()
    },
    notifyChatAffect(mood, intensity) {
      const item = projection
      if (
        cancelled()
        || panicHidden
        || isSilent?.() === true
        || visible !== true
        || sleeping !== false
        || item === undefined
        || !current(item)
        || !item.activated
        || mood === 'neutral'
      ) return
      void desktop.command({
        kind: 'chat-affect',
        generation: item.generation,
        mood,
        intensity: Math.max(0, Math.min(1, intensity)),
      }).catch(onError)
    },
    notifyExplainReaction: reaction => speechCtrl.notifyExplainReaction(reaction),
    isIdleEligible(nowMs = Date.now()) {
      return !cancelled() && !panicHidden && visible === true && view?.work.state === 'idle'
        && isVoiceCallIdle() && nowMs - lastUserInteractionAt >= 10 * 60_000
    },
    setDesktopInteraction(config) {
      desktopInteractionOverride = config
      syncDesktopInteraction()
    },
  }
}
