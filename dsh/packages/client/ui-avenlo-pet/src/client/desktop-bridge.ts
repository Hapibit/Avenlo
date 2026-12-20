/** Native projection of the pet owner, scoped to one Client plugin lifetime. */
import type { PetDesktopApi, PetDesktopAsset, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetAsset, PetCompanionState, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { selectFeedingActionsForTreat, selectPreferredFeedingActions } from './schedule.ts'
import { zh } from './locales.ts'
import { randomUUID } from './uuid.ts'
import { watchPetWithRetry } from './watch-retry.ts'
import { createPetBridgePlacementController } from './desktop-bridge-placement.ts'
import { createPetBridgeRequestController } from './desktop-bridge-requests.ts'
import { createPetBridgeSpeechController, prefillComposerFromExplainDraft } from './desktop-bridge-speech.ts'
import { createPetBridgeTactileController } from './desktop-bridge-tactile.ts'
import { createPetBridgeVoiceController } from './desktop-bridge-voice.ts'
import {
  buildCompanionStateCommand,
  formatPetLocaleCopy,
  mapWithConcurrency,
  reportOptionalBridgeFailure,
  sanitizeNoticeText,
  type BridgeInteractionScope,
  type BridgeProjection,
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

  const pendingTodoActions = new Map<string, {
    readonly id: string
    readonly text: string
    readonly updatedAt: number
    readonly expiresAt: number
  }>()
  let pendingTodoSeq = 0
  const registerTodoOptions = (
    options: readonly { readonly id: string; readonly text: string; readonly updatedAt: number }[],
  ): readonly import('@deepseek-ai/dsh-avenlo-pet/types').PetBubbleAction[] => {
    const now = Date.now()
    for (const [key, item] of pendingTodoActions.entries()) {
      if (item.expiresAt <= now) pendingTodoActions.delete(key)
    }
    return options.slice(0, 3).map((opt, idx) => {
      pendingTodoSeq += 1
      const id = `complete-todo:${String(pendingTodoSeq)}`
      pendingTodoActions.set(id, {
        id: opt.id,
        text: opt.text,
        updatedAt: opt.updatedAt,
        expiresAt: now + 90_000,
      })
      const clipped = opt.text.length > 14 ? `${opt.text.slice(0, 12)}…` : opt.text
      const label = t?.('bubbleCompleteTodo', { text: clipped })
        ?? zh.bubbleCompleteTodo.replace('{text}', clipped)
      return { id, label, primary: idx === 0 }
    })
  }

  const voiceCtrl = createPetBridgeVoiceController({
    petId, desktop, remote, t, sessionFailedText, lifetimeSignal: lifetime.signal,
    voice, recordSpeech, recordSpeechStream, currentSession, newSession, cancelled,
    getCurrentGeneration: () => view?.renderer.generation,
    stopSpeech: (reason) => { speechCtrl.stopSpeech(reason) },
    markChatReplySeen: (requestId, expiresAt) => { speechCtrl.markChatReplySeen(requestId, expiresAt) },
    registerTodoOptions,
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
  const cancelProjection = (): void => {
    requestCtrl.cancelAll()
    voiceCtrl.cancelEphemeralVoiceTurn()
    speechCtrl.stopSpeech('pet projection retired')
    const old = projection
    if (old?.sent && !old.activated && !old.activationRequested && !old.rejected) {
      void desktop.discard({ generation: old.generation, requestId: old.requestId, appearanceRevision: old.revision }).catch(onError)
    }
    clearTimeout(old?.startupTimer)
    old?.controller.abort(); projection = undefined
    commandKey = ''; workKey = ''; behaviorKey = ''; edgePeekKey = ''; windowSupervisorKey = ''; companionStateKey = ''; syncedVoiceCallActive = false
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
  const requestActivation = (item: BridgeProjection, confirmed: PetView): void => {
    if (!current(item) || !item.prepared || item.rejected || !matchesCommitted(item, confirmed)) return
    item.committed = confirmed
    item.candidate = false
    if (item.activationRequested) return
    // The request may synchronously produce its receipt; install the guard first.
    item.activationRequested = true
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
  const syncCommand = (): void => {
    const item = projection, command = view?.command, appearance = view?.appearance
    if (item === undefined || !current(item) || !item.activated || !view?.renderer.ready
      || command == null || appearance == null || view.pendingAppearance !== null) return
    if (command.rendererGeneration !== item.generation || command.appearanceRevision !== appearance.revision) return
    const stopping = command.cancelRequestedAt !== undefined || command.status === 'cancelled'
    const key = `${command.commandId}:${stopping ? 'stop' : 'play'}`
    if (key === commandKey || (!stopping && command.status !== 'accepted')) return
    commandKey = key
    const message = stopping
      ? { kind: 'stop' as const, generation: item.generation, commandId: command.commandId }
      : {
        kind: 'play' as const,
        generation: item.generation,
        identity: {
          petId: command.petId,
          sessionId: command.sessionId,
          playbackId: command.playbackId,
          commandId: command.commandId,
          appearanceRevision: command.appearanceRevision,
          rendererGeneration: command.rendererGeneration,
        },
        appearanceId: appearance.id,
        appearanceVersion: appearance.version,
        name: command.name,
      }
    void desktop.command(message).catch((error: unknown) => { if (current(item)) fail(error) })
  }
  const presentIfReady = (item: BridgeProjection): void => {
    if (!current(item) || !item.nativeReady || item.packet === undefined || item.sent) return
    item.sent = true
    void desktop.present(item.packet).then(() => { delete item.packet }).catch(async (error: unknown) => {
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
        const loadAsset = async (action: Pick<PetDesktopAsset, 'name' | 'role'>): Promise<PetDesktopAsset> => {
          const asset = await remote.asset(item.id, item.version, action.name, item.controller.signal)
          if (!isVideoMime(asset.mime)) throw new Error('Unsupported pet video type')
          return { name: action.name, role: action.role, mime: asset.mime, dataBase64: asset.dataBase64, digest: asset.digest }
        }
        const header = {
          generation: item.generation, requestId: item.requestId, appearanceId: item.id,
          appearanceVersion: item.version, appearanceRevision: item.revision,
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
    if (event.type === 'asset-ack') return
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
      if (item === undefined || !current(item) || !item.sent || item.confirming || item.prepared || item.rejected
        || event.requestId !== item.requestId || event.appearanceRevision !== item.revision) return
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
          await discard(item)
          fail(error)
        }
      }
      return
    }
    if (event.type === 'activated') {
      if (item === undefined || !current(item) || item.rejected || !item.activationRequested || item.activated
        || event.requestId !== item.requestId || event.appearanceRevision !== item.revision || item.committed === undefined) return
      item.activated = true
      item.activatedAt = Date.now()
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
      await remote.rendererDetached(event.generation, lifetime.signal)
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
      visible = false
      cancelVoiceAndWhisper(event.generation)
      void (voiceParticipant?.leave(event.generation) ?? voiceCtrl.disposeCall()).catch(onError)
      await remote.configure({ enabled: false }, frame.revision, lifetime.signal)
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
      if (event.actionId.startsWith('complete-todo:')) {
        const option = pendingTodoActions.get(event.actionId)
        pendingTodoActions.delete(event.actionId)
        if (option === undefined || option.expiresAt <= Date.now()) {
          await desktop.notice({ generation: event.generation, text: '这条待办确认已过期，可以直接跟我说要完成哪条～' }).catch(onError)
          return
        }
        if (remote.updateTodo === undefined) {
          await desktop.notice({ generation: event.generation, text: '当前待办更新通道暂不可用。' }).catch(onError)
          return
        }
        try {
          const updated = await remote.updateTodo(option.id, { done: true }, option.updatedAt, lifetime.signal)
          const msg = updated !== null
            ? `好耶！「${option.text}」已经帮你勾掉标成已完成啦～`
            : `待办「${option.text}」刚刚被改过，刷新后再确认试试～`
          await desktop.notice({ generation: event.generation, text: msg, actionHint: 'celebrate' }).catch(onError)
        } catch (err) {
          if (!cancelled()) {
            await desktop.notice({ generation: event.generation, text: '勾选待办时出了点小状况，请稍后再试～' }).catch(onError)
            onError(err)
          }
        }
        return
      }
      if (event.actionId === 'dismiss') {
        const noticeId = event.noticeId?.trim()
        if (noticeId !== undefined && noticeId.startsWith('proactive-') && remote.recordNoticeFeedback !== undefined) {
          try {
            await remote.recordNoticeFeedback({ outcome: 'dismissed', noticeId }, lifetime.signal)
          } catch (error) {
            reportOptionalBridgeFailure('notice dismissed calibration feedback skipped', error, lifetime.signal)
          }
        }
        return
      }
      if (event.actionId === 'stop-speech') {
        speechCtrl.stopSpeech('user stopped speech')
        return
      }
      if (event.actionId === 'replay-speech') {
        speechCtrl.replayLastSpeech(event.generation)
        return
      }
      if (event.actionId === 'spark-chat') {
        await tactileCtrl.handleSparkChat(event.generation)
        return
      }
      if (event.actionId === 'voice-reply') {
        await voiceCtrl.toggleVoiceReplyFromPrompt(
          event.generation,
          'voice-reply clicked',
          '正在听你说，再点一次发送…',
        )
        return
      }
      if (event.actionId === 'voice-reply-send') {
        await voiceCtrl.togglePushToTalk(event.generation, false, 'toggle')
        return
      }
      if (event.actionId === 'voice-reply-cancel') {
        voiceCtrl.cancelEphemeralVoiceTurn({ clearBubble: true, generation: event.generation })
        return
      }
      if (event.actionId === 'start-call') {
        await handleCallEvent({ type: 'call-request', generation: event.generation, requestId: randomUUID() })
        return
      }
      if (
        event.actionId === 'open-session'
        || event.actionId === 'observe-once'
        || event.actionId === 'quick-chat'
        || event.actionId === 'ask-file'
        || event.actionId === 'promote-session'
      ) {
        const targetSession = (event.sessionId !== undefined && event.sessionId.trim().length > 0
          ? (event.sessionId.trim() as SessionId)
          : undefined) ?? currentSession?.()
        const shouldFocusMain = event.actionId === 'open-session'
          || event.actionId === 'promote-session'
          || (focusSessionOnQuickChat && (event.actionId === 'quick-chat' || event.actionId === 'ask-file'))
        if (targetSession !== undefined && shouldFocusMain) {
          try {
            openSession?.(targetSession)
          } catch (error) {
            reportOptionalBridgeFailure('openSession navigation degraded on notice action', error)
          }
        }
        if (event.actionId !== 'promote-session') {
          const prefillText = speechCtrl.consumeExplainDraft(event.noticeId, event.draft)
          if (prefillText !== undefined && shouldFocusMain) {
            if (prefillComposer !== undefined) {
              void Promise.resolve(prefillComposer(targetSession, prefillText))
                .then((handled) => {
                  if (handled === true) {
                    if (typeof window !== 'undefined') {
                      window.dispatchEvent(new CustomEvent('avenlo-pet:prefill-composer', {
                        detail: { sessionId: targetSession, text: prefillText },
                      }))
                    }
                    return
                  }
                  prefillComposerFromExplainDraft(targetSession, prefillText)
                })
                .catch((error: unknown) => {
                  reportOptionalBridgeFailure('prefillComposer degraded to explain draft', error, lifetime.signal)
                  prefillComposerFromExplainDraft(targetSession, prefillText)
                })
            } else {
              prefillComposerFromExplainDraft(targetSession, prefillText)
            }
          }
        }
      } else if (event.actionId === 'feed' || event.actionId === 'drink') {
        const treat = event.actionId === 'drink' ? 'drink' : 'meal'
        const candidateActions = event.actionId === 'drink' ? item?.drinkActions : item?.feedingActions
        const feedName = candidateActions !== undefined ? [...candidateActions][0] : undefined
        const handledByClipReceipt = treat === 'meal'
          && feedName !== undefined
          && item?.feedingActions?.has(feedName) === true
          && selectedInteractionScope().session !== undefined
          && remote.recordFeeding !== undefined
        if (feedName !== undefined) {
          await tactileCtrl.playRequestedAction(feedName, event.generation, { skipFeedingReceipt: !handledByClipReceipt })
        }
        if (!handledByClipReceipt && remote.recordFeedingTreat !== undefined) {
          await tactileCtrl.handleFeeding({ type: 'feeding', generation: event.generation, treat })
        }
      } else if (event.actionId === 'organize-file') {
        const filePath = event.draft?.trim() ?? ''
        await requestCtrl.handleOrganizeFiles(event.generation, filePath.length > 0 ? [filePath] : [])
      } else if (event.actionId === 'open-organized') {
        const entryId = event.draft?.trim() ?? ''
        if (entryId.length === 0 || remote.openOrganizedEntry === undefined) {
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            text: '无法定位该归档文件，请稍后再试~',
          }).catch(onError)
          return
        }
        try {
          const outcome = await remote.openOrganizedEntry({ entryId }, lifetime.signal)
          if (!outcome.ok && !cancelled()) {
            const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: cleanErr || '找不到该文件的位置，可能已被移动~',
            }).catch(onError)
          }
        } catch (err) {
          if (!cancelled()) {
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: '打开文件位置失败，请稍后重试~',
            }).catch(onError)
            onError(err)
          }
        }
      } else if (event.actionId === 'refile-organized') {
        const rawDraft = event.draft?.trim() ?? ''
        const pipeIndex = rawDraft.indexOf('|')
        if (pipeIndex === -1) {
          if (rawDraft.length === 0) {
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: '缺少归档记录标识，请重新整理后再改放~',
            }).catch(onError)
            return
          }
          let categories: readonly string[] = ['工作项目', '文档', '临时文件']
          if (remote.listOrganizeCategories !== undefined) {
            try {
              const listed = await remote.listOrganizeCategories(lifetime.signal)
              if (listed.length > 0) categories = listed
            } catch (error) {
              reportOptionalBridgeFailure('listOrganizeCategories degraded to defaults', error, lifetime.signal)
            }
          }
          if (cancelled()) return
          const quickChoices = categories.slice(0, 3)
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            text: '想把这份文件改放到哪个分类呀？',
            priority: 'interactive',
            capsule: { tone: 'dark', label: '改放位置' },
            actions: quickChoices.map((category, index) => ({
              id: 'refile-organized',
              label: category,
              ...(index === 0 ? { primary: true } : {}),
              draft: `${rawDraft}|${category}`,
            })),
          }).catch(onError)
          return
        }
        const entryId = rawDraft.slice(0, pipeIndex).trim()
        const category = rawDraft.slice(pipeIndex + 1).trim()
        if (entryId.length === 0 || category.length === 0 || remote.refileOrganizedEntry === undefined) {
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            text: '改放位置失败，请检查目标分类后重试~',
          }).catch(onError)
          return
        }
        try {
          const outcome = await remote.refileOrganizedEntry({
            ...(petId === undefined ? {} : { petId }),
            entryId,
            category,
          }, lifetime.signal)
          if (cancelled()) return
          if (!outcome.ok) {
            const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: cleanErr || '改放位置失败，请稍后重试~',
            }).catch(onError)
            return
          }
          const updatedEntry = outcome.entry
          const nextCategory = (updatedEntry?.category ?? category).trim() || category
          const summary = updatedEntry !== undefined
            ? formatPetLocaleCopy(t, 'organizeRefiledWithFile', { category: nextCategory, fileName: updatedEntry.fileName })
            : formatPetLocaleCopy(t, 'organizeRefiledPlain', { category: nextCategory })
          const payload = requestCtrl.buildOrganizedSummaryNotice(
            updatedEntry ?? {
              entryId,
              petId: petId ?? LEGACY_PET_ID,
              sourcePath: '',
              targetPath: '',
              fileName: '',
              category: nextCategory,
              reason: '',
              status: 'refiled',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            nextCategory,
            summary,
          )
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            ...payload,
          }).catch(onError)
        } catch (err) {
          if (!cancelled()) {
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: '改放位置失败，请稍后重试~',
            }).catch(onError)
            onError(err)
          }
        }
      } else if (event.actionId === 'undo-organized') {
        const entryId = event.draft?.trim() ?? ''
        if (entryId.length === 0 || remote.undoOrganizedEntry === undefined) {
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            text: '撤销通道暂不可用，请稍后重试~',
          }).catch(onError)
          return
        }
        try {
          const outcome = await remote.undoOrganizedEntry({ entryId }, lifetime.signal)
          if (cancelled()) return
          if (!outcome.ok) {
            const cleanErr = sanitizeNoticeText((outcome.error ?? '').replace(/^pet:\s*/u, ''))
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: cleanErr || '撤销归档失败，请稍后重试~',
            }).catch(onError)
            return
          }
          const restoredText = outcome.entry?.fileName
            ? formatPetLocaleCopy(t, 'organizeRestoredWithFile', { fileName: outcome.entry.fileName })
            : formatPetLocaleCopy(t, 'organizeRestoredPlain')
          await desktop.notice({
            generation: event.generation,
            noticeId: `organize-reply-${randomUUID()}`,
            text: sanitizeNoticeText(restoredText) || formatPetLocaleCopy(t, 'organizeRestoredPlain'),
            capsule: { tone: 'dark', label: '已撤销' },
          }).catch(onError)
        } catch (err) {
          if (!cancelled()) {
            await desktop.notice({
              generation: event.generation,
              noticeId: `organize-reply-${randomUUID()}`,
              text: '撤销归档失败，请稍后重试~',
            }).catch(onError)
            onError(err)
          }
        }
      } else if (event.actionId === 'sleep') {
        if (item !== undefined && current(item) && item.activated) {
          manualBubbleSleep = true
          if (!softSleeping) {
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
        }
      }
      return
    }
    if (event.type === 'action-request') {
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
    pendingTodoActions.clear()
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
      if (cancelled() || item === undefined || !current(item) || !item.activated) return
      void desktop.command({ kind: 'panic-hide', generation: item.generation, hidden }).catch(onError)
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
