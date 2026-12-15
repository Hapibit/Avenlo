/** Source-safe registration boundary for owner controls and native projection. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { PetChatAffectMood, PetDesktopApi, PetFeedingTreat, PetGestureKind } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetChatReplyView, PetCompanionState, PetCustomAppearance, PetOrganizeBatchResult,
  PetOrganizePreviewItem, PetOrganizeUserRules, PetOrganizedEntry, PetVibePreset, PetView,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-avenlo-pet/remote'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { formatMoney, formatWallets } from './balance-display.ts'
import { reminderText } from './todo-policy.ts'
import {
  createReminderTargets,
  installReminderAudioUnlock,
  isBrowserColdStartAutoplayBlocked,
  playReminderPcm,
  playReminderPcmStream,
  resetReminderAudioContext,
  startTodoReminderClient,
} from './todo-reminder-client.ts'
import { isAutoplayBlockedError } from './desktop-bridge-speech.ts'
import type { ReminderLease, ReminderVersion } from '@deepseek-ai/dsh-avenlo-pet/types'
import { PetPage, PET_PANEL_ID } from './PetPage.tsx'
import { NS, zh, en } from './locales.ts'
import { inferChatAffectFromText, inferCompanionMoodAffect } from './schedule.ts'
import {
  createPetVoiceCoordinator, LEGACY_PET_ID, startPetDesktopBridge,
  type PetBridgeHandle, type PetBridgeOptions, type PetBridgeRemote,
  type PetExplainReactionInput, type PetVoiceControl, type PetVoiceCoordinator,
} from './desktop-bridge.ts'
import type {
  PetCollectionStatus,
  PetCollectionView,
  PetListOrganizedEntriesRequest,
  PetPageInjected,
  SelectedPetView,
  StartupGreetingStatus,
} from './types.ts'
import { petRetryDelays, waitForPetRetry, watchPetWithRetry } from './watch-retry.ts'

/** Client services consumed by this package. */
export const inject = ['remote', 'connection', 'slots', 'locale', 'resources', 'sessions', 'workspaces', 'uiWorkspace']

/**
 * Mount pet settings and renderer integration for the current Client lifetime.
 * @param ctx Client context.
 * @param contributions Generated owner Remote faces.
 * @param desktop Optional restricted native carrier.
 * @returns Reverse-order disposal.
 */
export async function mountPetUi(
  ctx: Context, contributions: readonly TypertRemoteContribution[], desktop: PetDesktopApi | undefined = desktopApi(),
): Promise<() => Promise<void>> {
  const remotes: (() => void | Promise<void>)[] = []
  const release = async () => { for (const dispose of [...remotes].reverse()) await dispose() }
  try {
    for (const contribution of contributions) remotes.push(await ctx.remote.$mount(contribution))
    const ui = ctx.inject(['remote.avenloPet'], (child) => { registerUi(child, desktop) })
    try { await ui } catch (error) { await ui.dispose(); throw error }
    return async () => {
      try {
        await ui.dispose()
      } finally {
        await resetReminderAudioContext()
        await release()
      }
    }
  } catch (error) { await release(); throw error }
}

async function unwrap<T>(result: Promise<RemoteResult<T>>): Promise<T> {
  const frame = await result
  if (!frame.ok) throw frame.error
  return frame.value
}

function isOrganizeUserRules(value: unknown): value is PetOrganizeUserRules {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const excludePatterns: unknown = Reflect.get(value, 'excludePatterns')
  const extensionOverrides: unknown = Reflect.get(value, 'extensionOverrides')
  const keywordOverrides: unknown = Reflect.get(value, 'keywordOverrides')
  if (excludePatterns !== undefined && !Array.isArray(excludePatterns)) return false
  if (
    extensionOverrides !== undefined
    && (typeof extensionOverrides !== 'object' || extensionOverrides === null || Array.isArray(extensionOverrides))
  ) {
    return false
  }
  if (keywordOverrides !== undefined && !Array.isArray(keywordOverrides)) return false
  return true
}

async function waitForSpeech<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let detach = () => {}
  const interrupted = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error('Pet speech cancelled', { cause: reason }))
    }
    if (signal.aborted) abort()
    else {
      signal.addEventListener('abort', abort, { once: true })
      detach = () => { signal.removeEventListener('abort', abort) }
    }
  })
  try { return await Promise.race([work, interrupted]) }
  finally { detach() }
}

function registerUi(ctx: Context, desktop: PetDesktopApi | undefined): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }))
  ctx.effect(() => installReminderAudioUnlock())
  const owner = ctx.remote.avenloPet
  const automaticOwner = owner as typeof owner & {
    requestAutomaticWhisper?: (petId: string, sessionId: import('@deepseek-ai/dsh-session/types').SessionId, requestId: string, signal: AbortSignal) => Promise<RemoteResult<{ queued: true; requestId: string }>>
    synthesizeSpeechStream?: (text: string, signal: AbortSignal) => AsyncIterable<string>
    transcribeSpeech?: (pcm16Base64: string, signal: AbortSignal) => Promise<RemoteResult<string>>
  }
  const library: {
    listCustomAppearances?(signal: AbortSignal): Promise<RemoteResult<PetCustomAppearance[]>>
    removeCustomAppearance?(id: string, version: string, signal: AbortSignal): Promise<RemoteResult<void>>
  } = owner
  const listCustomAppearances = library.listCustomAppearances?.bind(library)
  const removeCustomAppearance = library.removeCustomAppearance?.bind(library)
  const interactions: {
    recordPetSleep?(
      id: string, session: SessionId | null, generation: number, interactionId: number, sleeping: boolean, signal: AbortSignal,
    ): Promise<RemoteResult<boolean>>
    recordPetGesture?(
      id: string, session: SessionId | null, generation: number, gestureId: number, kind: PetGestureKind, signal: AbortSignal,
    ): Promise<RemoteResult<boolean>>
    recordGesture?(
      request: { petId?: string; sessionId?: SessionId; gesture: PetGestureKind }, signal: AbortSignal,
    ): Promise<RemoteResult<boolean>>
    recordPetFeeding?(
      ...args: unknown[]
    ): Promise<RemoteResult<boolean>>
    recordNoticeFeedback?(
      request: {
        outcome: 'replied' | 'dismissed' | 'ignored' | 'silenced_after'
        noticeId?: string
        kind?: string
      },
      signal: AbortSignal,
    ): Promise<RemoteResult<{
      ok: boolean
      kind?: string
      cooldownMultiplier?: number
      consecutiveNegative?: number
    }>>
    sendRichInput?(
      request: {
        petId?: string
        sessionId: string
        paths?: readonly string[]
        inlineImages?: readonly { name: string; mime: string; dataBase64: string }[]
        inlineText?: string
        mode?: 'ask' | 'kb'
      },
      signal: AbortSignal,
    ): Promise<RemoteResult<{ ok: boolean; mode: 'ask' | 'kb'; error?: string }>>
    sendEphemeralChat?(
      request: {
        petId?: string
        text: string
        requestId: string
        sessionId?: string
        synthetic?: boolean
        displayUserText?: string
      },
      signal: AbortSignal,
    ): Promise<RemoteResult<{
      ok: boolean
      reply?: string
      error?: string
    }>>
    watchChatReplies?(signal: AbortSignal): AsyncIterable<PetChatReplyView>
  } = owner
  const recordSleep = interactions.recordPetSleep?.bind(interactions)
  const recordPetGestureFn = typeof interactions.recordPetGesture === 'function'
    ? interactions.recordPetGesture.bind(interactions)
    : undefined
  const recordSimpleGestureFn = typeof interactions.recordGesture === 'function'
    ? interactions.recordGesture.bind(interactions)
    : undefined
  const recordFeedingRaw = typeof interactions.recordPetFeeding === 'function'
    ? interactions.recordPetFeeding.bind(interactions)
    : undefined
  const recordNoticeFeedbackFn = typeof interactions.recordNoticeFeedback === 'function'
    ? interactions.recordNoticeFeedback.bind(interactions)
    : undefined
  const sendRichInputFn = typeof interactions.sendRichInput === 'function'
    ? interactions.sendRichInput.bind(interactions)
    : undefined
  const sendEphemeralChatFn = typeof interactions.sendEphemeralChat === 'function'
    ? interactions.sendEphemeralChat.bind(interactions)
    : undefined
  const forwardGesture = async (
    petId: string,
    session: SessionId | null,
    generation: number,
    gestureId: number,
    kind: PetGestureKind,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (recordPetGestureFn !== undefined) {
      try {
        return await unwrap(recordPetGestureFn(petId, session, generation, gestureId, kind, signal))
      } catch (_gestureErr) {
        if (kind === 'petting') throw _gestureErr
        // Legacy hosts accepting only 'petting' fall back cleanly when optional simple gesture exists.
      }
    }
    if (recordSimpleGestureFn !== undefined) {
      return unwrap(recordSimpleGestureFn({
        petId,
        gesture: kind,
        ...(session === null ? {} : { sessionId: session }),
      }, signal))
    }
    return false
  }
  const forwardFeedingTreat = async (
    petId: string,
    session: SessionId | null,
    treat: PetFeedingTreat,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (recordFeedingRaw !== undefined) {
      try {
        return await unwrap(recordFeedingRaw({
          petId,
          treat,
          ...(session === null ? {} : { sessionId: session }),
        }, undefined, undefined, undefined, signal))
      } catch (_feedErr) {
        // 若远端仍要求旧 5 参签名，对解渴/安慰类回退 recordSimpleGestureFn。
      }
    }
    if (recordSimpleGestureFn !== undefined && (treat === 'drink' || treat === 'token')) {
      return unwrap(recordSimpleGestureFn({
        petId,
        gesture: 'soothe',
        ...(session === null ? {} : { sessionId: session }),
      }, signal))
    }
    return false
  }
  const watchChatReplies = typeof interactions.watchChatReplies === 'function'
    ? interactions.watchChatReplies.bind(interactions)
    : undefined
  const organizerOwner: {
    organizeFiles?(
      request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules },
      signal: AbortSignal,
    ): Promise<RemoteResult<PetOrganizeBatchResult>>
    previewOrganizeFiles?(
      request: { petId?: string; paths: readonly string[]; warehouseDir?: string; rules?: PetOrganizeUserRules },
      signal: AbortSignal,
    ): Promise<RemoteResult<readonly PetOrganizePreviewItem[]>>
    refileOrganizedEntry?(
      request: { petId?: string; entryId: string; category: string; warehouseDir?: string },
      signal: AbortSignal,
    ): Promise<RemoteResult<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>>
    undoOrganizedEntry?(
      request: { entryId: string },
      signal: AbortSignal,
    ): Promise<RemoteResult<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>>
    openOrganizedEntry?(
      request: { entryId: string },
      signal: AbortSignal,
    ): Promise<RemoteResult<{ ok: boolean; entry?: PetOrganizedEntry; error?: string }>>
    listOrganizeCategories?(signal: AbortSignal): Promise<RemoteResult<readonly string[]>>
    listOrganizedEntries?(
      request: PetListOrganizedEntriesRequest | undefined,
      signal: AbortSignal,
    ): Promise<RemoteResult<readonly PetOrganizedEntry[]>>
  } = owner
  const organizeFilesFn = typeof organizerOwner.organizeFiles === 'function'
    ? organizerOwner.organizeFiles.bind(organizerOwner)
    : undefined
  const previewOrganizeFilesFn = typeof organizerOwner.previewOrganizeFiles === 'function'
    ? organizerOwner.previewOrganizeFiles.bind(organizerOwner)
    : undefined
  const refileOrganizedEntryFn = typeof organizerOwner.refileOrganizedEntry === 'function'
    ? organizerOwner.refileOrganizedEntry.bind(organizerOwner)
    : undefined
  const undoOrganizedEntryFn = typeof organizerOwner.undoOrganizedEntry === 'function'
    ? organizerOwner.undoOrganizedEntry.bind(organizerOwner)
    : undefined
  const openOrganizedEntryFn = typeof organizerOwner.openOrganizedEntry === 'function'
    ? organizerOwner.openOrganizedEntry.bind(organizerOwner)
    : undefined
  const listOrganizeCategoriesFn = typeof organizerOwner.listOrganizeCategories === 'function'
    ? organizerOwner.listOrganizeCategories.bind(organizerOwner)
    : undefined
  const listOrganizedEntriesFn = typeof organizerOwner.listOrganizedEntries === 'function'
    ? organizerOwner.listOrganizedEntries.bind(organizerOwner)
    : undefined
  const proactiveReader: {
    getProactiveSettings?(
      request: { petId?: string },
      signal: AbortSignal,
    ): Promise<RemoteResult<{
      desktopWatchEnabled?: boolean
      warehouseDir?: string
      organizeRules?: PetOrganizeUserRules
      edgePeekEnabled?: boolean
      windowSupervisorEnabled?: boolean
    }>>
    setProactiveSettings(
      request: {
        petId?: string
        enabled?: boolean
        vibePreset?: PetVibePreset
        ambientSightEnabled?: boolean
        voiceEnabled?: boolean
        voiceHotkey?: string
        dailyMaxTurns?: number
        dailyMaxTokens?: number
        desktopWatchEnabled?: boolean
        warehouseDir?: string
        organizeRules?: PetOrganizeUserRules
        edgePeekEnabled?: boolean
        windowSupervisorEnabled?: boolean
      },
      signal: AbortSignal,
    ): Promise<RemoteResult<{
      ok: boolean
      enabled: boolean
      vibePreset: PetVibePreset
      ambientSightEnabled: boolean
      voiceEnabled: boolean
      voiceHotkey: string
      desktopWatchEnabled: boolean
      warehouseDir: string
      organizeRules?: PetOrganizeUserRules
      edgePeekEnabled: boolean
      windowSupervisorEnabled: boolean
      dailyTurnsUsed: number
      dailyTokensUsed: number
      dailyMaxTurns: number
      dailyMaxTokens: number
    }>>
  } = owner
  const getProactiveSettingsFn = typeof proactiveReader.getProactiveSettings === 'function'
    ? proactiveReader.getProactiveSettings.bind(proactiveReader)
    : undefined
  const remote: PetBridgeRemote = {
    watch: signal => owner.watch(signal),
    listTodos: signal => unwrap(owner.listTodos(signal)),
    addTodo: (input, signal) => unwrap(owner.addTodo(input, signal)),
    updateTodo: (id, patch, expected, signal) => unwrap(owner.updateTodo(id, patch, expected, signal)),
    removeTodo: (id, expected, signal) => unwrap(owner.removeTodo(id, expected, signal)),
    catalog: (id, version, signal) => unwrap(owner.catalog(id, version, signal)),
    configure: (update, expected, signal) => unwrap(owner.configure(update, expected, signal)),
    importAppearance: (manifest, files, expected, signal) => unwrap(owner.importAppearance(manifest, files, expected, signal)),
    play: (name, revision, signal) => unwrap(owner.play(name, revision, signal)),
    stop: signal => unwrap(owner.stop(signal)),
    asset: (id, version, name, signal) => unwrap(owner.asset(id, version, name, signal)),
    confirmAppearance: (id, success, reason, signal) => unwrap(owner.confirmAppearance(id, success, reason, signal)),
    rendererReady: (sessionId, generation, signal) => unwrap(owner.rendererReady(sessionId, generation, signal)),
    rendererDetached: (generation, signal) => unwrap(owner.rendererDetached(generation, signal)),
    report: (receipt, signal) => unwrap(owner.report(receipt, signal)),
    ...(recordPetGestureFn === undefined && recordSimpleGestureFn === undefined ? {} : {
      recordGesture: (session, generation, gestureId, kind, signal) =>
        forwardGesture(LEGACY_PET_ID, session, generation, gestureId, kind, signal),
    }),
    ...(recordFeedingRaw === undefined && recordSimpleGestureFn === undefined ? {} : {
      recordFeedingTreat: (session, treat, signal) => forwardFeedingTreat(LEGACY_PET_ID, session, treat, signal),
    }),
    ...(recordNoticeFeedbackFn === undefined ? {} : {
      recordNoticeFeedback: (request, signal) => unwrap(recordNoticeFeedbackFn(request, signal)),
    }),
    ...(sendRichInputFn === undefined ? {} : {
      sendRichInput: (request, signal) => unwrap(sendRichInputFn({ ...request, petId: request.petId ?? LEGACY_PET_ID }, signal)),
    }),
    ...(sendEphemeralChatFn === undefined ? {} : {
      sendEphemeralChat: (request, signal) => unwrap(sendEphemeralChatFn({ ...request, petId: request.petId ?? LEGACY_PET_ID }, signal)),
    }),
    ...(watchChatReplies === undefined ? {} : {
      watchChatReplies: (signal: AbortSignal) => watchChatReplies(signal),
    }),
    ...(organizeFilesFn === undefined ? {} : {
      organizeFiles: (request, signal) => unwrap(organizeFilesFn({ ...request, petId: request.petId ?? LEGACY_PET_ID }, signal)),
    }),
    ...(refileOrganizedEntryFn === undefined ? {} : {
      refileOrganizedEntry: (request, signal) =>
        unwrap(refileOrganizedEntryFn({ ...request, petId: request.petId ?? LEGACY_PET_ID }, signal)),
    }),
    ...(undoOrganizedEntryFn === undefined ? {} : {
      undoOrganizedEntry: (request, signal) => unwrap(undoOrganizedEntryFn(request, signal)),
    }),
    ...(openOrganizedEntryFn === undefined ? {} : {
      openOrganizedEntry: (request, signal) => unwrap(openOrganizedEntryFn(request, signal)),
    }),
    ...(listOrganizeCategoriesFn === undefined ? {} : {
      listOrganizeCategories: signal => unwrap(listOrganizeCategoriesFn(signal)),
    }),
    sendInput: (sessionId, text, requestId, signal) => unwrap(owner.sendInput(sessionId, text, requestId, signal)),
    ...(typeof owner.synthesizeSpeech === 'function'
      ? { synthesizeSpeech: (text: string, signal: AbortSignal) => unwrap(owner.synthesizeSpeech(text, signal)) }
      : {}),
    ...(typeof automaticOwner.synthesizeSpeechStream === 'function'
      ? {
        synthesizeSpeechStream: (text: string, signal: AbortSignal) => {
          const stream = automaticOwner.synthesizeSpeechStream
          if (typeof stream !== 'function') {
            throw new Error('Speech stream unavailable')
          }
          return stream(text, signal)
        },
      }
      : {}),
    ...(typeof automaticOwner.transcribeSpeech === 'function'
      ? {
        transcribeSpeech: (pcm16Base64: string, signal: AbortSignal) => {
          const fn = automaticOwner.transcribeSpeech
          if (typeof fn !== 'function') throw new Error('Speech transcription unavailable')
          return unwrap(fn(pcm16Base64, signal))
        },
      }
      : {}),
  }
  // The legacy view is used only when the owner does not expose the collection stream.
  const petView = createSnapshotStore<PetView | undefined>(undefined)
  const petCollection = createSnapshotStore<PetCollectionView | undefined>(undefined)
  const supportsCollection = typeof owner.watchPets === 'function'
  const collectionStatus = createSnapshotStore<PetCollectionStatus>(supportsCollection ? 'loading' : 'legacy')
  const selectedPet = createSnapshotStore<SelectedPetView | undefined>(undefined)
  const desktopError = createSnapshotStore(false)
  const failures = new Set<string>()
  const markFailure = (key: string): void => { failures.add(key); desktopError.set(failures.size > 0) }
  const clearFailure = (key: string): void => { failures.delete(key); desktopError.set(failures.size > 0) }
  const reportBridgeError = (key: string, currentGeneration?: number, activatedGeneration?: number): void => {
    if (activatedGeneration !== undefined && currentGeneration === activatedGeneration) ctx.logger.warn('桌宠操作未完成')
    else markFailure(key)
  }
  const t = ctx.locale.bind(NS)
  const sessions = ctx.get('sessions') as ISessions
  const urlSessionId = (): string | undefined => {
    // Node-based source tests and embedded surfaces can have no DOM.
    const pathname = typeof globalThis.location === 'undefined' ? '' : globalThis.location.pathname
    if (typeof pathname === 'string') {
      const match = /\/sessions\/([^/]+)/u.exec(pathname)
      if (match?.[1]) {
        try { return decodeURIComponent(match[1]) } catch { return match[1] }
      }
    }
    if (typeof globalThis.document === 'undefined') return undefined
    const domId = globalThis.document.querySelector('[data-session-id]')?.getAttribute('data-session-id')
    return domId && domId.length > 0 ? domId : undefined
  }
  const resolveSessionSelection = (): {
    readonly session: import('@deepseek-ai/dsh-session/types').SessionId | undefined
    readonly ambiguous: boolean
  } => {
    const roots = Object.values(sessions.list.getSnapshot().byId)
      .filter(session => session.parentId === undefined && session.origin !== 'subagent')
    const matches = roots.filter(session => (session.retainedBy.mainView ?? 0) > 0)
    if (matches.length === 1) return { session: matches[0]?.id, ambiguous: false }
    const focusedId = urlSessionId()
    if (matches.length > 1) {
      if (focusedId !== undefined) {
        const matchedByUrl = matches.find(session => String(session.id) === focusedId)
        if (matchedByUrl !== undefined) return { session: matchedByUrl.id, ambiguous: false }
      }
      const [latest, runnerUp] = matches.filter(session => Number.isFinite(session.updatedAt))
        .sort((left, right) => right.updatedAt - left.updatedAt)
      if (latest !== undefined && (runnerUp === undefined || latest.updatedAt > runnerUp.updatedAt)) {
        return { session: latest.id, ambiguous: false }
      }
      return { session: undefined, ambiguous: true }
    }
    if (focusedId !== undefined) {
      const knownRoot = roots.find(session => String(session.id) === focusedId)
      if (knownRoot !== undefined) return { session: knownRoot.id, ambiguous: false }
    }
    return { session: undefined, ambiguous: false }
  }
  const currentSession = (): import('@deepseek-ai/dsh-session/types').SessionId | undefined =>
    resolveSessionSelection().session
  const newSession = async (): Promise<import('@deepseek-ai/dsh-session/types').SessionId> => {
    const resolved = resolveSessionSelection()
    if (resolved.session !== undefined) return resolved.session
    if (resolved.ambiguous || typeof sessions.create !== 'function') {
      throw new Error('请先选择一个对话。')
    }
    return sessions.create()
  }
  const startChat = async (text: string, requestId: string,
    signal: AbortSignal): Promise<import('@deepseek-ai/dsh-session/types').SessionId> => {
    const target = currentSession() ?? await newSession()
    await remote.sendInput(target, text, requestId, signal)
    return target
  }
  const watchSession = (listener: () => void): (() => void) => sessions.list.subscribe(listener)
  const openSession = (sessionId: import('@deepseek-ai/dsh-session/types').SessionId): void => {
    const workspace = ctx.get('uiWorkspace') as { openSession?(target: string): void } | undefined
    workspace?.openSession?.(String(sessionId))
    void desktop?.focusMainWindow?.().catch(() => {})
  }
  const prefillComposer = async (
    targetSession: import('@deepseek-ai/dsh-session/types').SessionId | undefined,
    text: string,
  ): Promise<boolean> => {
    const trimmed = text.trim()
    const resolvedId = targetSession ?? currentSession()
    if (trimmed.length === 0 || resolvedId === undefined) return false
    const sessionId = String(resolvedId)
    try {
      const readService = (name: string): unknown => {
        const getter: unknown = Reflect.get(ctx, 'get')
        return typeof getter === 'function' ? Reflect.apply(getter, ctx, [name]) : undefined
      }
      const sessionsSvc = readService('sessions') as {
        using?: <T>(
          id: string,
          options: { readonly source: string },
          fn: (ref: { readonly binding: { readonly ctx: unknown } }) => Promise<T>,
        ) => Promise<T>
        scope?: (id: string) => { get(name: string): unknown } | undefined
      } | undefined
      const conversation = readService('conversation') as {
        input?: {
          requestDraftInitialization?: (
            binding: unknown,
            options: { readonly prompt: string; readonly whenDraftExists: 'keep' | 'append' | 'replace' },
          ) => string
          for?: (scope: unknown) => {
            setDraft?: (value: string) => void
            focus?: () => void
            state?: { getSnapshot?: () => { readonly draft?: string; readonly phase?: string } }
          } | undefined
        }
      } | undefined
      if (typeof sessionsSvc?.using === 'function' && typeof conversation?.input?.requestDraftInitialization === 'function') {
        const initDraft = conversation.input.requestDraftInitialization.bind(conversation.input)
        const inputFor = conversation.input.for?.bind(conversation.input)
        await sessionsSvc.using(sessionId, { source: 'avenloPet' }, (reference) => {
          initDraft(reference.binding, { prompt: trimmed, whenDraftExists: 'keep' })
          try { inputFor?.(reference.binding.ctx)?.focus?.() } catch { /* Composer may not be mounted yet. */ }
          return Promise.resolve()
        })
        return true
      }
      const scope = typeof sessionsSvc?.scope === 'function' ? sessionsSvc.scope(sessionId) : undefined
      const scopedConversation = scope?.get('conversation') as typeof conversation
      const sessionInput = scopedConversation?.input?.for?.(scope)
      if (typeof sessionInput?.setDraft === 'function') {
        const snap = sessionInput.state?.getSnapshot?.()
        if (snap?.phase !== undefined && snap.phase !== 'plain') return true
        if ((snap?.draft ?? '').trim().length === 0) {
          sessionInput.setDraft(trimmed)
        }
        sessionInput.focus?.()
        return true
      }
    } catch {
      // Degrade cleanly if session or conversation service is unavailable.
    }
    return false
  }
  let voiceControl: PetVoiceControl | undefined
  const activityListeners = new Set<() => void>()
  const activityChanged = (): void => {
    for (const listener of activityListeners) listener()
  }
  void ctx.inject(['avenloVoice'], (child) => {
    const control = child.get('avenloVoice') as PetVoiceControl
    voiceControl = control
    const unsubscribe = control.subscribeActivity?.(activityChanged)
    activityChanged()
    child.effect(() => () => {
      unsubscribe?.()
      if (voiceControl === control) { voiceControl = undefined; activityChanged() }
    })
  })
  const watchActivity = (listener: () => void): (() => void) => {
    activityListeners.add(listener)
    return () => { activityListeners.delete(listener) }
  }
  const voice = (): PetVoiceControl | undefined => voiceControl
  const queryBalance = async (signal: AbortSignal): Promise<string | null> => {
    const result = await unwrap(owner.queryBalance(signal))
    if (!result.ok) {
      if (result.reason === 'unsupported') return `当前默认模型服务商 ${result.provider} 暂不支持余额查询`
      if (result.reason === 'not-signed-in') return '账号未登录'
      if (result.reason === 'credential-missing') return `当前服务商 ${result.provider} 未配置查询凭据`
      if (result.reason === 'account-unavailable') return '账号服务不可用'
      if (result.reason === 'invalid-response') return '余额数据异常'
      return '查询失败，请稍后重试'
    }
    if ('wallets' in result) return formatWallets(result.wallets)
    const windows = result.windows
    const windowText = [windows.rolling === undefined ? null : `5小时 ${windows.rolling.percent}%`,
      windows.weekly === undefined ? null : `本周 ${windows.weekly.percent}%`,
      `本月 ${windows.monthly.percent}%`].filter(value => value !== null).join(' / ')
    const usage = result.usage
    return `用量：${windowText}${usage === undefined ? '' : `；${usage.requests} 次请求，${usage.totalTokens} tokens，约 $${formatMoney(usage.spentUsd)}`}`
  }
  const scopedRemote = (petId: string, onView: (view: PetView) => void): PetBridgeRemote => ({
    listTodos: signal => unwrap(owner.listTodos(signal)),
    addTodo: (input, signal) => unwrap(owner.addTodo(input, signal)),
    updateTodo: (id, patch, expected, signal) => unwrap(owner.updateTodo(id, patch, expected, signal)),
    removeTodo: (id, expected, signal) => unwrap(owner.removeTodo(id, expected, signal)),
    watch: async function* (signal) {
      for await (const frame of owner.watchPet(petId, signal)) { onView(frame); yield frame }
    },
    catalog: (id, version, signal) => unwrap(owner.catalogPet(petId, id, version, signal)),
    configure: (update, expected, signal) => unwrap(owner.configurePet(petId, update, expected, signal)),
    importAppearance: (manifest, files, expected, signal) => unwrap(owner.importPetAppearance(petId, manifest, files, expected, signal)),
    play: (name, revision, signal) => unwrap(owner.playPet(petId, name, revision, signal)),
    stop: signal => unwrap(owner.stopPet(petId, signal)),
    asset: (id, version, name, signal) => unwrap(owner.assetPet(petId, id, version, name, signal)),
    confirmAppearance: (id, success, reason, signal) => unwrap(owner.confirmPetAppearance(petId, id, success, reason, signal)),
    rendererReady: (sessionId, generation, signal) => unwrap(owner.rendererPetReady(petId, sessionId, generation, signal)),
    rendererDetached: (generation, signal) => unwrap(owner.rendererPetDetached(petId, generation, signal)),
    report: (receipt, signal) => unwrap(owner.reportPet(petId, receipt, signal)),
    ...(recordSleep === undefined ? {} : {
      recordSleep: (session, generation, interactionId, sleeping, signal) =>
        unwrap(recordSleep(petId, session, generation, interactionId, sleeping, signal)),
    }),
    ...(recordPetGestureFn === undefined && recordSimpleGestureFn === undefined ? {} : {
      recordGesture: (session, generation, gestureId, kind, signal) =>
        forwardGesture(petId, session, generation, gestureId, kind, signal),
    }),
    ...(recordFeedingRaw === undefined ? {} : {
      recordFeeding: (session, generation, playbackId, signal) =>
        unwrap(recordFeedingRaw(petId, session, generation, playbackId, signal)),
    }),
    ...(recordFeedingRaw === undefined && recordSimpleGestureFn === undefined ? {} : {
      recordFeedingTreat: (session, treat, signal) => forwardFeedingTreat(petId, session, treat, signal),
    }),
    ...(recordNoticeFeedbackFn === undefined ? {} : {
      recordNoticeFeedback: (request, signal) => unwrap(recordNoticeFeedbackFn(request, signal)),
    }),
    ...(sendRichInputFn === undefined ? {} : {
      sendRichInput: (request, signal) => unwrap(sendRichInputFn({ ...request, petId }, signal)),
    }),
    ...(sendEphemeralChatFn === undefined ? {} : {
      sendEphemeralChat: (request, signal) => unwrap(sendEphemeralChatFn({ ...request, petId }, signal)),
    }),
    ...(watchChatReplies === undefined ? {} : {
      watchChatReplies: async function* (signal: AbortSignal) {
        for await (const reply of watchChatReplies(signal)) {
          if (selectedId === undefined || selectedId === petId) {
            yield reply
          }
        }
      },
    }),
    ...(organizeFilesFn === undefined ? {} : {
      organizeFiles: (request, signal) => unwrap(organizeFilesFn({ ...request, petId }, signal)),
    }),
    ...(refileOrganizedEntryFn === undefined ? {} : {
      refileOrganizedEntry: (request, signal) => unwrap(refileOrganizedEntryFn({ ...request, petId }, signal)),
    }),
    ...(undoOrganizedEntryFn === undefined ? {} : {
      undoOrganizedEntry: (request, signal) => unwrap(undoOrganizedEntryFn(request, signal)),
    }),
    ...(openOrganizedEntryFn === undefined ? {} : {
      openOrganizedEntry: (request, signal) => unwrap(openOrganizedEntryFn(request, signal)),
    }),
    ...(listOrganizeCategoriesFn === undefined ? {} : {
      listOrganizeCategories: signal => unwrap(listOrganizeCategoriesFn(signal)),
    }),
    sendInput: (sessionId, text, requestId, signal) => unwrap(owner.sendInput(sessionId, text, requestId, signal)),
    ...(remote.synthesizeSpeech === undefined ? {} : { synthesizeSpeech: remote.synthesizeSpeech }),
    ...(remote.synthesizeSpeechStream === undefined ? {} : { synthesizeSpeechStream: remote.synthesizeSpeechStream }),
    ...(remote.transcribeSpeech === undefined ? {} : { transcribeSpeech: remote.transcribeSpeech }),
    ...(typeof automaticOwner.requestAutomaticWhisper !== 'function' ? {} : {
      requestAutomaticWhisper: (sessionId: import('@deepseek-ai/dsh-session/types').SessionId, requestId: string, signal: AbortSignal) =>
        unwrap(automaticOwner.requestAutomaticWhisper(petId, sessionId, requestId, signal)),
    }),
    ...(typeof owner.watchWhisper !== 'function' || typeof owner.requestWhisper !== 'function'
      || typeof owner.cancelWhisper !== 'function' ? {} : {
        watchWhisper: (signal: AbortSignal) => owner.watchWhisper(petId, signal),
        requestWhisper: (sessionId: import('@deepseek-ai/dsh-session/types').SessionId, requestId: string, imageName: string | undefined, signal: AbortSignal) =>
          unwrap(owner.requestWhisper(petId, sessionId, requestId, imageName, signal)),
        cancelWhisper: (requestId: string, signal: AbortSignal) => unwrap(owner.cancelWhisper(petId, requestId, signal)),
      }),
  })
  let legacyAbort: AbortController | undefined
  let collectionAbort: AbortController | undefined
  let selectionAbort: AbortController | undefined
  let selectionGeneration = 0
  let selectedId: string | undefined
  let stopped = false
  const isStopped = (signal?: AbortSignal): boolean => stopped || signal?.aborted === true
  let retryFailedBridge: (petId: string) => void = () => {}
  let retryCollection = (): void => {}
  const selectPet = (petId: string, manual = true): void => {
    if (stopped) return
    if (manual) retryFailedBridge(petId)
    if (collectionStatus.getSnapshot() !== 'ready') {
      selectedId = petId; selectionAbort?.abort(); selectionAbort = undefined; selectionGeneration++; selectedPet.set(undefined)
      return
    }
    if (selectedId === petId && selectionAbort !== undefined && !selectionAbort.signal.aborted) return
    selectionGeneration++
    const generation = selectionGeneration
    selectionAbort?.abort()
    selectedPet.set(undefined)
    selectedId = petId
    const controller = new AbortController()
    selectionAbort = controller
    void (async () => {
      try {
        for await (const frame of watchPetWithRetry(signal => owner.watchPet(petId, signal), controller.signal, 'Pet selection watch ended')) {
          if (isStopped(controller.signal) || generation !== selectionGeneration) return
          selectedPet.set({ petId, view: frame })
          clearFailure('selection')
        }
      } catch {
        if (!isStopped(controller.signal) && generation === selectionGeneration) {
          selectedPet.set(undefined); markFailure('selection')
        }
      } finally {
        if (selectionAbort === controller) selectionAbort = undefined
      }
    })()
  }
  let voiceCoordinator: PetVoiceCoordinator | undefined
  let activeOwnerToken: string | undefined
  const startupGreetedPets = new Set<string>()
  const startupStatuses = createSnapshotStore<Readonly<Record<string, StartupGreetingStatus>>>({})
  const ambientStore = createSnapshotStore<{ resting: 'awake' | 'nap' | 'sleep'; windowKey: string; activity?: string }>({
    resting: 'awake',
    windowKey: '',
  })
  const companionFactorsStore = createSnapshotStore<Omit<PetCompanionState, 'resting'>>({})
  const companionNameStore = createSnapshotStore<string | undefined>(undefined)
  const petVibePresets = new Map<string, PetVibePreset>()
  const desktopInteractionByPet = new Map<string, { edgePeekEnabled: boolean; windowSupervisorEnabled: boolean }>()
  const desktopInteractionListeners = new Set<(
    targetPetId: string | undefined,
    config: { edgePeekEnabled: boolean; windowSupervisorEnabled: boolean },
  ) => void>()
  const publishDesktopInteraction = (
    targetPetId: string | undefined,
    config: { edgePeekEnabled: boolean; windowSupervisorEnabled: boolean },
  ): void => {
    if (targetPetId !== undefined) desktopInteractionByPet.set(targetPetId, config)
    for (const listener of desktopInteractionListeners) listener(targetPetId, config)
  }
  const companionStateListeners = new Set<() => void>()
  const notifyCompanionState = (): void => {
    for (const listener of companionStateListeners) listener()
  }
  const chatAffectListeners = new Set<(mood: PetChatAffectMood, intensity: number) => void>()
  const emitChatAffect = (mood: PetChatAffectMood, intensity: number): void => {
    if (mood === 'neutral') return
    for (const listener of chatAffectListeners) listener(mood, intensity)
  }
  let expression: { silent: boolean; moodLabel?: string } | undefined
  let previousMoodLabel: string | undefined
  let startupExpression: ReturnType<NonNullable<PetBridgeOptions['startupExpressionState']>> = 'ready'
  let expressionDeadline: ReturnType<typeof setTimeout> | undefined
  const finishExpressionWait = (): void => {
    clearTimeout(expressionDeadline)
    if (startupExpression !== 'pending') return
    startupExpression = 'ready'
    activityChanged()
  }
  ctx.effect(() => () => { clearTimeout(expressionDeadline) })
  void ctx.inject(['remote.avenloCompanion'], (child) => {
    type CompanionMoodRaw = { energy: number; warmth: number; calm: number }
    type CompanionVitalsRaw = { hunger: number; thirst: number; sleepiness: number }
    type CompanionCurrentPayload = {
      persona?: { name: string }
      current?: {
        mood?: { current?: CompanionMoodRaw; energy?: number; warmth?: number; calm?: number }
        vitals?: { current?: CompanionVitalsRaw; hunger?: number; thirst?: number; sleepiness?: number }
      }
      mood?: { current?: CompanionMoodRaw; energy?: number; warmth?: number; calm?: number }
      vitals?: { current?: CompanionVitalsRaw; hunger?: number; thirst?: number; sleepiness?: number }
    }
    const clamp01 = (value: number): number => Math.max(0, Math.min(1, value))
    const companion = child.get('remote.avenloCompanion') as {
      watchExpression?(signal: AbortSignal): AsyncIterable<{ silent: boolean; moodLabel?: string }>
      watchAmbient?(signal: AbortSignal): AsyncIterable<{
        resting: 'awake' | 'nap' | 'sleep'
        start?: string
        end?: string
        activity?: string
      }>
      globalCurrent?(signal: AbortSignal): Promise<RemoteResult<CompanionCurrentPayload> | CompanionCurrentPayload>
      bodyOverview?(month: string, day: string, signal: AbortSignal): Promise<RemoteResult<{
        state?: readonly { key?: string; value?: number }[]
      }> | {
        state?: readonly { key?: string; value?: number }[]
      }>
      watchSettingsChanges?(signal: AbortSignal): AsyncIterable<number>
    }
    const watch = companion.watchExpression?.bind(companion)
    const watchAmbient = companion.watchAmbient?.bind(companion)
    const globalCurrent = companion.globalCurrent?.bind(companion)
    const bodyOverview = companion.bodyOverview?.bind(companion)
    const watchSettings = companion.watchSettingsChanges?.bind(companion)
    if (watch === undefined && watchAmbient === undefined && globalCurrent === undefined && bodyOverview === undefined) return
    child.effect(() => {
      let active: AbortController | undefined
      const refresh = () => {
        active?.abort()
        if (stopped) return
        const controller = new AbortController()
        active = controller
        const readFactors = (globalCurrent !== undefined || bodyOverview !== undefined)
          ? async (): Promise<void> => {
            const currentFactors = companionFactorsStore.getSnapshot()
            let validMood = currentFactors.mood
            let validVitals = currentFactors.vitals
            let validAnger = currentFactors.anger
            if (globalCurrent !== undefined) {
              const response = await globalCurrent(controller.signal)
              if (controller.signal.aborted) return
              const payload = 'ok' in response ? (response.ok ? response.value : undefined) : response
              const nextName = payload?.persona?.name
              if (typeof nextName === 'string' && nextName.trim().length > 0) companionNameStore.set(nextName.trim())
              const nestedMood = payload?.current?.mood
              const flatOrLegacyMood = payload?.mood
              const moodCurrent = nestedMood?.current
                ?? (typeof nestedMood?.energy === 'number' ? nestedMood : undefined)
                ?? flatOrLegacyMood?.current
                ?? (typeof flatOrLegacyMood?.energy === 'number' ? flatOrLegacyMood : undefined)
              const nestedVitals = payload?.current?.vitals
              const flatOrLegacyVitals = payload?.vitals
              const vitalsCurrent = nestedVitals?.current
                ?? (typeof nestedVitals?.hunger === 'number' ? nestedVitals : undefined)
                ?? flatOrLegacyVitals?.current
                ?? (typeof flatOrLegacyVitals?.hunger === 'number' ? flatOrLegacyVitals : undefined)
              validMood = moodCurrent !== undefined
                && typeof moodCurrent.energy === 'number' && Number.isFinite(moodCurrent.energy)
                && typeof moodCurrent.warmth === 'number' && Number.isFinite(moodCurrent.warmth)
                && typeof moodCurrent.calm === 'number' && Number.isFinite(moodCurrent.calm)
                ? {
                  energy: clamp01(moodCurrent.energy),
                  warmth: clamp01(moodCurrent.warmth),
                  calm: clamp01(moodCurrent.calm),
                }
                : undefined
              validVitals = vitalsCurrent !== undefined
                && typeof vitalsCurrent.hunger === 'number' && Number.isFinite(vitalsCurrent.hunger)
                && typeof vitalsCurrent.thirst === 'number' && Number.isFinite(vitalsCurrent.thirst)
                && typeof vitalsCurrent.sleepiness === 'number' && Number.isFinite(vitalsCurrent.sleepiness)
                ? {
                  hunger: clamp01(vitalsCurrent.hunger),
                  thirst: clamp01(vitalsCurrent.thirst),
                  sleepiness: clamp01(vitalsCurrent.sleepiness),
                }
                : undefined
            }
            if (bodyOverview !== undefined) {
              try {
                const nowDate = new Date()
                const yyyy = String(nowDate.getFullYear())
                const mm = String(nowDate.getMonth() + 1).padStart(2, '0')
                const dd = String(nowDate.getDate()).padStart(2, '0')
                const bodyResponse = await bodyOverview(`${yyyy}-${mm}`, `${yyyy}-${mm}-${dd}`, controller.signal)
                if (controller.signal.aborted) return
                const bodyPayload = 'ok' in bodyResponse ? (bodyResponse.ok ? bodyResponse.value : undefined) : bodyResponse
                const angerEntry = bodyPayload?.state?.find(item => item.key === 'anger')
                validAnger = typeof angerEntry?.value === 'number' && Number.isFinite(angerEntry.value)
                  ? clamp01(angerEntry.value / 100)
                  : undefined
              } catch (err: unknown) {
                if (!controller.signal.aborted) child.logger.warn(String(err))
              }
            }
            companionFactorsStore.set({
              ...(validMood === undefined ? {} : { mood: validMood }),
              ...(validVitals === undefined ? {} : { vitals: validVitals }),
              ...(validAnger === undefined ? {} : { anger: validAnger }),
            })
          }
          : undefined
        if (watch !== undefined) {
          // Only a fresh snapshot can lift a confirmed silent posture.
          if (startupExpression === 'ready') {
            startupExpression = 'pending'
            expressionDeadline = setTimeout(finishExpressionWait, 30_000)
            activityChanged()
          }
          void (async () => {
            try {
              for await (const frame of watchPetWithRetry(watch, controller.signal, 'Companion expression watch ended')) {
                if (controller.signal.aborted) return
                clearTimeout(expressionDeadline)
                const nextMoodLabel = frame.moodLabel?.trim()
                const changedLabel = nextMoodLabel !== undefined && nextMoodLabel.length > 0 && nextMoodLabel !== previousMoodLabel
                previousMoodLabel = nextMoodLabel
                expression = frame
                startupExpression = frame.silent ? 'blocked' : 'ready'
                if (changedLabel && !frame.silent) {
                  const mappedMood = inferCompanionMoodAffect(nextMoodLabel)
                  if (mappedMood !== 'neutral') {
                    emitChatAffect(mappedMood, 0.62)
                  } else {
                    const inferred = inferChatAffectFromText(nextMoodLabel)
                    if (inferred.mood !== 'neutral') emitChatAffect(inferred.mood, inferred.intensity)
                  }
                }
                activityChanged()
                notifyCompanionState()
                if (readFactors !== undefined) {
                  void readFactors().catch((err: unknown) => {
                    if (!controller.signal.aborted) child.logger.warn(String(err))
                  })
                }
              }
            } catch (error) {
              if (!controller.signal.aborted) {
                finishExpressionWait()
                child.logger.error(error)
              }
            }
          })()
        }
        if (watchAmbient !== undefined) {
          void (async () => {
            try {
              for await (const frame of watchPetWithRetry(watchAmbient, controller.signal, 'Companion ambient watch ended')) {
                if (controller.signal.aborted) return
                const activity = typeof frame.activity === 'string' && frame.activity.trim().length > 0 ? frame.activity.trim() : undefined
                ambientStore.set({
                  resting: frame.resting,
                  windowKey: `${frame.resting}:${frame.start ?? ''}:${frame.end ?? ''}`,
                  ...(activity === undefined ? {} : { activity }),
                })
              }
            } catch (error) {
              if (!controller.signal.aborted) child.logger.warn(String(error))
            }
          })()
        }
        if (readFactors !== undefined) {
          const factorsTimer = setInterval(() => {
            if (!controller.signal.aborted) {
              void readFactors().catch((err: unknown) => {
                if (!controller.signal.aborted) child.logger.warn(String(err))
              })
            }
          }, 60_000)
          controller.signal.addEventListener('abort', () => { clearInterval(factorsTimer) }, { once: true })
          void (async () => {
            try {
              await readFactors()
              if (watchSettings === undefined || controller.signal.aborted) return
              for await (const _frame of watchPetWithRetry(watchSettings, controller.signal, 'Companion settings watch ended')) {
                await readFactors()
              }
            } catch (error) {
              if (!controller.signal.aborted) child.logger.warn(String(error))
            }
          })()
        }
      }
      const offReset = child.on('connection/reset', refresh)
      refresh()
      return () => {
        active?.abort()
        offReset()
      }
    })
  })
  const isSilent = (): boolean => startupExpression === 'blocked'
  const moodLabel = (): string | undefined => expression?.moodLabel
  const proactiveVoiceByPet = new Map<string, boolean>()
  let currentVoiceHotkey: string | undefined
  const syncProactiveVoiceFromView = (petId: string, frame: PetView): void => {
    const cfg = frame.profile.proactiveChat
    const desiredHotkey = typeof cfg?.voiceHotkey === 'string' && cfg.voiceHotkey.trim().length > 0
      ? cfg.voiceHotkey
      : 'Alt+Space'
    if (desiredHotkey !== currentVoiceHotkey) {
      currentVoiceHotkey = desiredHotkey
      void desktop?.setVoiceHotkey?.(desiredHotkey).catch(() => {})
    }
    if (cfg === undefined) {
      if (petVibePresets.delete(petId)) notifyCompanionState()
      return
    }
    if (petVibePresets.get(petId) !== cfg.vibePreset) {
      petVibePresets.set(petId, cfg.vibePreset)
      notifyCompanionState()
    }
    proactiveVoiceByPet.set(petId, cfg.vibePreset === 'focus-silent' ? false : (cfg.voiceEnabled !== false))
  }
  const canPlayPetSpeech = (): boolean => {
    if (isSilent()) return false
    const activity = voice()?.activity
    return activity === undefined || (activity.idle && !activity.muted && activity.stopState === 'clear')
  }
  let startupSynthesisAttempted = false
  let startupAttemptInFlight = false
  let activeNormalSpeechController: AbortController | undefined
  let playbackQueue = Promise.resolve()
  const withPlaybackSlot = async (
    signal: AbortSignal,
    play: (playbackSignal: AbortSignal, markStarted: () => void) => Promise<void>,
    started?: () => void,
  ): Promise<void> => {
    const previous = playbackQueue
    let release: () => void = () => {}
    const slot = new Promise<void>((resolve) => { release = resolve })
    playbackQueue = previous.then(() => slot)
    const deadline = new AbortController()
    const timer = setTimeout(() => { deadline.abort(new Error('Pet audio playback did not start in time')) }, 10_000)
    const combined = AbortSignal.any([signal, deadline.signal])
    try {
      await waitForSpeech(previous, combined)
      combined.throwIfAborted()
      await play(combined, () => {
        clearTimeout(timer)
        started?.()
      })
    } finally { clearTimeout(timer); release() }
  }
  const playPcm = (pcm: string, signal: AbortSignal, started?: () => void, level?: (value: number) => void): Promise<void> =>
    withPlaybackSlot(signal, (playbackSignal, markStarted) =>
      playReminderPcm(pcm, playbackSignal, markStarted, level), started)
  const playReminderWithPreempt = (
    pcm: string,
    signal: AbortSignal,
    started?: () => void,
    level?: (value: number) => void,
  ): Promise<void> => {
    if (activeNormalSpeechController !== undefined) {
      activeNormalSpeechController.abort(new Error('Preempted by todo reminder'))
      activeNormalSpeechController = undefined
    }
    return playPcm(pcm, signal, started, level)
  }
  const playPcmStream = (
    chunks: AsyncIterable<string>,
    signal: AbortSignal,
    started?: () => void,
    level?: (value: number) => void,
  ): Promise<void> =>
    withPlaybackSlot(signal, (playbackSignal, markStarted) =>
      playReminderPcmStream(chunks, playbackSignal, markStarted, level), started)
  const petSpeech: NonNullable<PetBridgeOptions['speech']> = async (text, signal, onPlaybackStart, onPlaybackLevel, source, onStage) => {
    if (!canPlayPetSpeech()) { onStage?.('skipped'); return }
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const check = () => { if (!canPlayPetSpeech()) controller.abort() }
    const unwatch = watchActivity(check)
    let stage: 'synthesis' | 'playback' = 'synthesis'
    const isStartup = source === 'startup-greeting'
    if (isStartup && (startupSynthesisAttempted || startupAttemptInFlight)) {
      unwatch()
      onStage?.('skipped')
      return
    }
    if (isStartup) startupAttemptInFlight = true
    if (source !== 'preview') activeNormalSpeechController = controller
    const markStartupConsumed = (): void => {
      if (isStartup) startupSynthesisAttempted = true
    }
    try {
      combined.throwIfAborted()
      if (isStartup && isBrowserColdStartAutoplayBlocked()) {
        throw new Error('Audio context did not start')
      }
      const streamSynth = remote.synthesizeSpeechStream
      const unarySynth = remote.synthesizeSpeech
      if (streamSynth === undefined && unarySynth === undefined) throw new Error(t('whisperBroadcastFailed'))
      if (streamSynth !== undefined) {
        try {
          const firstChunkDeadline = new AbortController()
          const timer = setTimeout(() => { firstChunkDeadline.abort(new Error('Pet speech synthesis timed out')) }, 25_000)
          const firstChunkSignal = AbortSignal.any([combined, firstChunkDeadline.signal])
          const iterator = streamSynth(text, combined)[Symbol.asyncIterator]()
          let firstStep: IteratorResult<string>
          try { firstStep = await waitForSpeech(iterator.next(), firstChunkSignal) }
          catch (error) {
            void iterator.return?.().catch(() => {})
            throw error
          } finally { clearTimeout(timer) }
          combined.throwIfAborted()
          if (firstStep.done) {
            void iterator.return?.().catch(() => {})
            throw new Error('Pet speech stream yielded zero audio chunks')
          }
          stage = 'playback'
          onStage?.('audioReady')
          const remainingChunks: AsyncIterable<string> = {
            async *[Symbol.asyncIterator]() {
              try {
                let step: IteratorResult<string> = firstStep
                while (!step.done) {
                  yield step.value
                  step = await waitForSpeech(iterator.next(), combined)
                }
              } finally {
                await iterator.return?.().catch(() => {})
              }
            },
          }
          await playPcmStream(remainingChunks, combined, () => {
            markStartupConsumed()
            onStage?.('playback')
            onPlaybackStart?.()
          }, onPlaybackLevel)
          markStartupConsumed()
          return
        } catch (streamError) {
          if (combined.aborted || stage === 'playback' || unarySynth === undefined) throw streamError
          console.warn('[avenlo-pet] streaming TTS failed before playback; falling back to unary synthesis:', streamError)
        }
      }
      if (unarySynth === undefined) throw new Error(t('whisperBroadcastFailed'))
      const deadline = new AbortController()
      const timer = setTimeout(() => { deadline.abort(new Error('Pet speech synthesis timed out')) }, 25_000)
      const synthesisSignal = AbortSignal.any([combined, deadline.signal])
      let pcm: string
      try { pcm = await waitForSpeech(unarySynth(text, synthesisSignal), synthesisSignal) }
      finally { clearTimeout(timer) }
      combined.throwIfAborted()
      stage = 'playback'
      onStage?.('audioReady')
      await playPcm(pcm, combined, () => {
        markStartupConsumed()
        onStage?.('playback')
        onPlaybackStart?.()
      }, onPlaybackLevel)
      markStartupConsumed()
    } catch (error) {
      if (combined.aborted) {
        if (signal.aborted || !controller.signal.aborted) markStartupConsumed()
        onStage?.('cancelled')
        throw error
      }
      if (isStartup) {
        markStartupConsumed()
        if (isAutoplayBlockedError(error)) {
          onStage?.('skipped')
        } else {
          onStage?.(stage === 'synthesis' ? 'synthesisFailed' : 'playbackFailed')
          console.error(`[avenlo-pet] startup speech ${stage} failed`)
          console.warn(`[avenlo-pet] startup failure kind: ${error instanceof Error ? error.name : typeof error}`)
        }
      }
      throw error
    } finally {
      if (activeNormalSpeechController === controller) activeNormalSpeechController = undefined
      if (isStartup) startupAttemptInFlight = false
      unwatch()
    }
  }
  let reminderClient: ReturnType<typeof startTodoReminderClient> | undefined
  const reminderTargets = createReminderTargets()
  ctx.effect(() => {
    if (!desktop) return () => {}
    const todoRemote: {
      acquireTodoReminder?(version: ReminderVersion, durationMs: number, signal: AbortSignal): Promise<RemoteResult<ReminderLease | null>>
      validateTodoReminder?(lease: ReminderLease, signal: AbortSignal): Promise<RemoteResult<boolean>>
      confirmTodoReminder?(lease: ReminderLease, signal: AbortSignal): Promise<RemoteResult<boolean>>
      releaseTodoReminder?(lease: ReminderLease, signal: AbortSignal): Promise<RemoteResult<boolean>>
      synthesizeTodoReminder?(text: string, signal: AbortSignal): Promise<RemoteResult<string>>
    } = owner
    const acquireFn = todoRemote.acquireTodoReminder?.bind(todoRemote)
    const validateFn = todoRemote.validateTodoReminder?.bind(todoRemote)
    const confirmFn = todoRemote.confirmTodoReminder?.bind(todoRemote)
    const releaseFn = todoRemote.releaseTodoReminder?.bind(todoRemote)
    const synthesizeFn = todoRemote.synthesizeTodoReminder?.bind(todoRemote)
    if (!acquireFn || !validateFn || !confirmFn || !releaseFn) return () => {}
    const client = startTodoReminderClient({
      desktop,
      target: () => reminderTargets.select(selectedId, activeOwnerToken),
      systemTarget: () => isSilent() ? undefined : reminderTargets.systemOwner(activeOwnerToken),
      available: target => target.ownerToken === activeOwnerToken && reminderTargets.valid(target),
      list: async signal => await unwrap(owner.listTodos(signal)),
      acquire: (version, duration, signal) => unwrap(acquireFn(version, duration, signal)),
      validate: (lease, signal) => unwrap(validateFn(lease, signal)),
      confirm: (lease, signal) => unwrap(confirmFn(lease, signal)),
      release: (lease, signal) => unwrap(releaseFn(lease, signal)),
      formatReminder: (todo, snapshot) => reminderText(todo, snapshot, t),
      ...(typeof synthesizeFn === 'function' ? { synthesize: (text: string, signal: AbortSignal) => unwrap(synthesizeFn(text, signal)) } : {}),
      canPlayVoice: () => {
        if (isSilent()) return false
        const activity = voice()?.activity
        return activity?.idle === true && ! activity.muted && activity.stopState === 'clear'
      },
      subscribeVoice: (listener) => {
        return voice()?.subscribeActivity === undefined ? undefined : watchActivity(listener)
      },
      play: playReminderWithPreempt,
      onVoiceOutcome: (outcome) => { if (outcome === 'failed') ctx.logger.warn('待办提醒语音未完成播放') },
      onError: (error) => { ctx.logger.error(error) },
    })
    reminderClient = client
    const offDesktop = desktop.subscribe((event) => {
      if (event.ownerToken !== activeOwnerToken) return
      reminderTargets.event(event); client.refresh()
    })
    const offSelection = selectedPet.subscribe(() => { client.refresh() })
    const offActivity = watchActivity(() => { client.refresh() })
    return () => {
      offDesktop()
      offSelection()
      offActivity()
      client.dispose()
      if (reminderClient === client) reminderClient = undefined
    }
  })
  ctx.effect(() => {
    const desired = new Set<string>()
    const bridges = new Map<string, { token: symbol; handle: PetBridgeHandle }>()
    const tokens = new Map<string, symbol>()
    const retiring = new Map<string, Promise<void>>()
    const failedRetirement = new Set<string>()
    const pendingLeaseReleases = new Map<string, number>()
    const failedGeneration = new Map<string, number | undefined>()
    const retryCount = new Map<string, number>()
    const recovering = new Map<string, AbortController>()
    const startupSyncControllers = new Map<string, AbortController>()
    const releaseRenderer = async (petId: string, generation: number, signal: AbortSignal): Promise<PetView | null> => {
      signal.throwIfAborted()
      const timeout = new AbortController()
      const combined = AbortSignal.any([signal, timeout.signal])
      const timer = setTimeout(() => { timeout.abort(new Error('Pet renderer recovery timed out')) }, 3000)
      let abort: (() => void) | undefined
      const interrupted = new Promise<never>((_resolve, reject) => {
        abort = () => {
          const reason: unknown = combined.reason
          reject(reason instanceof Error ? reason : new Error('Pet renderer recovery cancelled', { cause: reason }))
        }
        combined.addEventListener('abort', abort, { once: true })
      })
      try {
        const detach = supportsCollection ? unwrap(owner.rendererPetDetached(petId, generation, combined))
          : remote.rendererDetached(generation, combined)
        return await Promise.race([detach, interrupted])
      }
      finally {
        clearTimeout(timer)
        if (abort !== undefined) combined.removeEventListener('abort', abort)
      }
    }
    let recoverBridge: (petId: string) => void = () => {}
    const wokenWindows = new Set<string>()
    let panicHidden = false
    const syncSoftSleep = (): void => {
      const ambient = ambientStore.getSnapshot()
      const factors = companionFactorsStore.getSnapshot()
      const currentMoodLabel = expression?.moodLabel?.trim()
      const collectionPets = petCollection.getSnapshot()?.pets
      const selectedSnapshot = selectedPet.getSnapshot()
      const wantRest = ambient.resting === 'nap' || ambient.resting === 'sleep'
      const now = Date.now()
      for (const [petId, { handle }] of bridges.entries()) {
        const vibePreset = petVibePresets.get(petId)
        const resolvedName = collectionPets?.find(pet => pet.petId === petId)?.name.trim()
          || (selectedSnapshot?.petId === petId ? selectedSnapshot.view.profile.name.trim() : undefined)
        const statePayload: PetCompanionState = {
          ...(resolvedName ? { petName: resolvedName } : {}),
          ...(factors.mood === undefined ? {} : { mood: factors.mood }),
          ...(factors.vitals === undefined ? {} : { vitals: factors.vitals }),
          ...(currentMoodLabel === undefined || currentMoodLabel.length === 0 ? {} : { moodLabel: currentMoodLabel }),
          ...(factors.anger === undefined ? {} : { anger: factors.anger }),
          ...(ambient.activity === undefined ? {} : { activity: ambient.activity }),
          ...(vibePreset === undefined ? {} : { vibePreset }),
          silent: expression?.silent === true,
          resting: ambient.resting,
        }
        handle.setCompanionState?.(statePayload)
        if (handle.isManualSleeping?.() !== true) {
          const allow = wantRest && !panicHidden && !wokenWindows.has(ambient.windowKey) && handle.isIdleEligible?.(now) === true
          handle.setSoftSleep?.(allow)
        }
      }
    }
    const onSoftSleepWake = (): void => {
      const windowKey = ambientStore.getSnapshot().windowKey
      if (windowKey) wokenWindows.add(windowKey)
      syncSoftSleep()
    }
    const startBridge = (petId: string): void => {
      if (stopped || desktop === undefined || (supportsCollection && activeOwnerToken === undefined)
        || !desired.has(petId) || bridges.has(petId)
        || retiring.has(petId) || recovering.has(petId) || failedGeneration.has(petId) || failedRetirement.has(petId)) return
      const token = Symbol(petId)
      const ownerToken = activeOwnerToken
      let lastGeneration: number | undefined
      let activatedGeneration: number | undefined
      let aliveSince: number | undefined
      tokens.set(petId, token)
      try {
        const handle = startPetDesktopBridge({
          ...(ownerToken === undefined ? {} : { petId, ownerToken }), remote: ownerToken === undefined
            ? { ...remote, watch: async function* (signal) {
              for await (const frame of remote.watch(signal)) {
                lastGeneration = frame.renderer.generation
                syncProactiveVoiceFromView(petId, frame)
                yield frame
              }
            } }
            : scopedRemote(petId, (frame) => {
              if (tokens.get(petId) !== token) return
              lastGeneration = frame.renderer.generation
              syncProactiveVoiceFromView(petId, frame)
              reminderTargets.frame(petId, ownerToken, frame)
              reminderClient?.refresh()
            }),
          desktop, t, ...(voiceCoordinator === undefined ? {} : { voiceCoordinator }), speech: petSpeech,
          recordSpeech: async (opts) => {
            const control = voice()
            if (typeof control?.recordUtterance !== 'function') {
              throw new Error('语音录音模块尚未就绪，请先启用语音模块~')
            }
            const winLoc = typeof window !== 'undefined'
              ? (Reflect.get(window, 'location') as { origin?: unknown } | undefined)
              : undefined
            if (typeof globalThis.fetch === 'function'
              && typeof winLoc?.origin === 'string'
              && /^https?:/iu.test(winLoc.origin)) {
              const checkAbort = new AbortController()
              const checkTimer = setTimeout(() => { checkAbort.abort() }, 2000)
              try {
                const checkSignal = opts?.signal !== undefined
                  ? AbortSignal.any([opts.signal, checkAbort.signal])
                  : checkAbort.signal
                const res = await fetch('plugins/avenlo-voice/settings', {
                  credentials: 'same-origin',
                  signal: checkSignal,
                })
                if (res.ok) {
                  const data: unknown = await res.json()
                  if (
                    typeof data === 'object'
                    && data !== null
                    && Reflect.get(data, 'ready') !== true
                    && Reflect.get(data, 'hasKey') === false
                  ) {
                    throw new Error(t('webPttNeedsBailianKey'))
                  }
                }
              } catch (err) {
                if (err instanceof Error && err.message === t('webPttNeedsBailianKey')) throw err
                if (opts?.signal?.aborted) throw err
                // Fail open when settings endpoint is mocked/unavailable in non-standard hosts.
              } finally {
                clearTimeout(checkTimer)
              }
            }
            return control.recordUtterance(opts)
          },
          proactiveVoiceEnabled: () => proactiveVoiceByPet.get(petId) ?? true,
          onStartupStatus: (status) => { startupStatuses.set({ ...startupStatuses.getSnapshot(), [petId]: status }) },
          isSilent, startupExpressionState: () => startupExpression, moodLabel, watchActivity, startupGreetedPets,
          onSoftSleepWake,
          focusSessionOnQuickChat: false,
          failureText: t('desktopFailed'), actionFailedText: t('actionFailed'), sessionFailedText: '请先选择一个对话。',
          startChat, newSession, openSession, prefillComposer, voice, queryBalance, currentSession, watchSession,
          onError: () => { if (tokens.get(petId) === token) reportBridgeError(petId, lastGeneration, activatedGeneration) },
          onAlive: () => {
            if (tokens.get(petId) === token) {
              activatedGeneration = lastGeneration
              aliveSince ??= performance.now()
              failedGeneration.delete(petId); clearFailure(petId)
            }
          },
        })
        bridges.set(petId, { token, handle })
        const cachedDesktop = desktopInteractionByPet.get(petId)
        if (cachedDesktop !== undefined) handle.setDesktopInteraction?.(cachedDesktop)
        if (getProactiveSettingsFn !== undefined) {
          startupSyncControllers.get(petId)?.abort()
          const syncController = new AbortController()
          startupSyncControllers.set(petId, syncController)
          void unwrap(getProactiveSettingsFn(ownerToken === undefined ? {} : { petId }, syncController.signal))
            .then((settings) => {
              if (stopped || tokens.get(petId) !== token || syncController.signal.aborted) return
              publishDesktopInteraction(petId, {
                edgePeekEnabled: settings.edgePeekEnabled === true,
                windowSupervisorEnabled: settings.windowSupervisorEnabled === true,
              })
            })
            .catch(() => { /* optional startup desktop interaction sync */ })
            .finally(() => {
              if (startupSyncControllers.get(petId) === syncController) startupSyncControllers.delete(petId)
            })
        }
        if (panicHidden) handle.setPanicHidden?.(true)
        syncSoftSleep()
        const ended = (): void => {
          if (stopped || tokens.get(petId) !== token || !desired.has(petId)) return
          startupSyncControllers.get(petId)?.abort()
          startupSyncControllers.delete(petId)
          bridges.delete(petId)
          tokens.delete(petId)
          reminderTargets.remove(petId)
          reminderClient?.refresh()
          failedGeneration.set(petId, lastGeneration)
          markFailure(petId)
          if (aliveSince !== undefined && performance.now() - aliveSince >= 5000) retryCount.delete(petId)
          recoverBridge(petId)
        }
        void handle.done.then(ended, (error: unknown) => { ctx.logger.error(error); ended() })
      } catch (error) {
        tokens.delete(petId); markFailure(petId); ctx.logger.error(error)
        failedGeneration.set(petId, lastGeneration)
        recoverBridge(petId)
      }
    }
    recoverBridge = (petId: string): void => {
      if (stopped || !desired.has(petId) || bridges.has(petId) || retiring.has(petId) || recovering.has(petId)
        || !failedGeneration.has(petId)) return
      const delay = petRetryDelays[retryCount.get(petId) ?? 0]
      if (delay === undefined) return
      const controller = new AbortController(), generation = failedGeneration.get(petId)
      recovering.set(petId, controller)
      retryCount.set(petId, (retryCount.get(petId) ?? 0) + 1)
      void (async () => {
        let restart = false
        let retry = false
        try {
          if (!await waitForPetRetry(delay, controller.signal)) return
          if (generation !== undefined && await releaseRenderer(petId, generation, controller.signal) === null) return
          restart = !isStopped(controller.signal) && desired.has(petId)
        } catch {
          if (!isStopped() && desired.has(petId) && recovering.get(petId) === controller) {
            retry = true
            ctx.logger.warn('桌宠租约恢复失败')
          }
        } finally {
          if (recovering.get(petId) === controller) recovering.delete(petId)
          if (restart) { failedGeneration.delete(petId); startBridge(petId) }
          else if (retry) recoverBridge(petId)
        }
      })()
    }
    retryFailedBridge = (petId: string): void => {
      if (!failedGeneration.has(petId) || bridges.has(petId)) return
      recovering.get(petId)?.abort()
      recovering.delete(petId)
      retryCount.delete(petId)
      recoverBridge(petId)
    }
    const retireBridge = (petId: string, reconnectingCollection = false): void => {
      startupSyncControllers.get(petId)?.abort()
      startupSyncControllers.delete(petId)
      recovering.get(petId)?.abort(); recovering.delete(petId)
      const failedLease = failedGeneration.get(petId)
      if (reconnectingCollection && failedLease !== undefined) pendingLeaseReleases.set(petId, failedLease)
      failedGeneration.delete(petId); retryCount.delete(petId)
      const entry = bridges.get(petId)
      if (entry === undefined) { clearFailure(petId); return }
      bridges.delete(petId)
      petVibePresets.delete(petId)
      proactiveVoiceByPet.delete(petId)
      tokens.delete(petId)
      reminderTargets.remove(petId)
      reminderClient?.refresh()
      clearFailure(petId)
      const task = entry.handle.dispose(
        reconnectingCollection ? (generation) => { pendingLeaseReleases.set(petId, generation) } : undefined,
      ).catch((error: unknown) => {
        failedRetirement.add(petId); markFailure(`cleanup:${petId}`); ctx.logger.error(error)
      }).finally(() => {
        retiring.delete(petId)
        if (!stopped && desired.has(petId)) startBridge(petId)
      })
      retiring.set(petId, task)
    }
    let resumeConnection: () => void
    let pauseConnection: (() => void) | undefined
    if (supportsCollection) {
      const suspendCollection = (): void => {
        collectionAbort?.abort()
        collectionAbort = undefined
        collectionStatus.set('failed'); petCollection.set(undefined)
        selectionAbort?.abort(); selectionAbort = undefined; selectionGeneration++; selectedPet.set(undefined)
        clearFailure('selection')
        desired.clear(); activeOwnerToken = undefined; reminderTargets.clear(); reminderClient?.refresh()
        for (const petId of bridges.keys()) retireBridge(petId, true)
        for (const petId of failedGeneration.keys()) retireBridge(petId, true)
        markFailure('collection')
      }
      const watchCollection = (): void => {
        if (stopped || collectionAbort !== undefined) return
        const controller = new AbortController()
        const expectedOwner = desktop?.currentOwner?.() ?? null
        let claimed = desktop === undefined
        let streamEnded = false
        const endedNormally = () => streamEnded
        let stage: 'stream' | 'cleanup' | 'claim' | 'apply' = 'stream'
        collectionAbort = controller; collectionStatus.set('loading')
        void (async () => {
          try {
            for await (const frame of watchPetWithRetry(signal => owner.watchPets(signal), controller.signal,
              'Pet collection watch ended', (ended) => { streamEnded = ended })) {
              if (isStopped(controller.signal) || collectionAbort !== controller) return
              if (!claimed && desktop !== undefined) {
                if (typeof desktop.currentOwner !== 'function'
                  || typeof desktop.claimOwner !== 'function') throw new Error('pet desktop owner claim unavailable')
                stage = 'cleanup'
                await Promise.all([...retiring.values()])
                if (isStopped(controller.signal) || collectionAbort !== controller) return
                await Promise.all([...pendingLeaseReleases].map(async ([petId, generation]) => {
                  await releaseRenderer(petId, generation, controller.signal)
                  pendingLeaseReleases.delete(petId)
                }))
                if (isStopped(controller.signal) || collectionAbort !== controller) return
                const oldCoordinator = voiceCoordinator
                await oldCoordinator?.dispose()
                if (voiceCoordinator === oldCoordinator) voiceCoordinator = undefined
                if (isStopped(controller.signal) || collectionAbort !== controller) return
                stage = 'claim'
                const claim = await desktop.claimOwner({ expectedOwner })
                if (isStopped(controller.signal) || collectionAbort !== controller) return
                reminderTargets.clear()
                activeOwnerToken = claim.ownerToken
                // The successor owner claim atomically revokes every old native window.
                for (const petId of failedRetirement) clearFailure(`cleanup:${petId}`)
                failedRetirement.clear()
                reminderClient?.refresh()
                voiceCoordinator = createPetVoiceCoordinator({
                  desktop, ownerToken: claim.ownerToken, t, newSession, currentSession, openSession, voice, watchActivity, sessionFailedText: '请先选择一个对话。',
                  onError: () => { if (!stopped) ctx.logger.warn('桌宠语音通话操作未完成') },
                })
                claimed = true
              }
              if (desktop !== undefined && desktop.currentOwner?.() !== activeOwnerToken) {
                stage = 'claim'
                throw new Error('pet desktop owner was revoked')
              }
              stage = 'apply'
              const loading = collectionStatus.getSnapshot() === 'loading'
              const previous = new Set(desired)
              desired.clear()
              for (const pet of frame.pets) desired.add(pet.petId)
              petCollection.set(frame); collectionStatus.set('ready')
              for (const petId of bridges.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of recovering.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of failedGeneration.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of desired) startBridge(petId)
              if (selectedId === undefined || (!desired.has(selectedId) && (loading || previous.has(selectedId)))) {
                const next = frame.pets[0]
                if (next === undefined) {
                  selectionAbort?.abort(); selectionAbort = undefined; selectionGeneration++
                  selectedId = undefined; selectedPet.set(undefined)
                }
                else selectPet(next.petId, false)
              } else if (!failures.has('selection') && (selectionAbort === undefined || selectionAbort.signal.aborted)) {
                selectPet(selectedId, false)
              }
              clearFailure('collection')
              stage = 'stream'
            }
          } catch {
            if (!isStopped(controller.signal) && collectionAbort === controller) {
              console.warn(endedNormally() && stage === 'stream' ? '[avenlo-pet] collection stream ended' : `[avenlo-pet] collection ${stage} error`)
              collectionAbort = undefined; suspendCollection()
            }
          } finally {
            if (isStopped(controller.signal)) console.warn('[avenlo-pet] collection aborted')
            controller.abort()
            if (collectionAbort === controller) collectionAbort = undefined
          }
        })()
      }
      pauseConnection = suspendCollection
      resumeConnection = () => {
        if (collectionStatus.getSnapshot() === 'ready' && failedRetirement.size > 0) suspendCollection()
        if (collectionStatus.getSnapshot() === 'failed') watchCollection()
        if (failures.has('selection') && selectedId !== undefined) {
          clearFailure('selection')
          selectPet(selectedId, false)
        }
        for (const petId of failedGeneration.keys()) retryFailedBridge(petId)
      }
      watchCollection()
    } else {
      const watchLegacy = (): void => {
        if (stopped || legacyAbort !== undefined) return
        const controller = new AbortController()
        legacyAbort = controller
        void (async () => {
          try {
            for await (const frame of watchPetWithRetry(remote.watch, controller.signal, 'Pet settings watch ended')) {
              if (isStopped(controller.signal)) return
              petView.set(frame)
              clearFailure('legacy-settings')
            }
          } catch (error) {
            if (!isStopped(controller.signal)) {
              petView.set(undefined)
              markFailure('legacy-settings')
              ctx.logger.error(error)
            }
          } finally {
            if (legacyAbort === controller) legacyAbort = undefined
          }
        })()
      }
      desired.add(LEGACY_PET_ID)
      startBridge(LEGACY_PET_ID)
      resumeConnection = () => { watchLegacy(); retryFailedBridge(LEGACY_PET_ID) }
      watchLegacy()
    }
    retryCollection = resumeConnection
    const offReset = ctx.on('connection/reset', resumeConnection)
    const connection = ctx.get('connection') as ConnectionHandle
    let generation = connection.generation.getSnapshot()?.id
    const offGeneration = connection.generation.subscribe(() => {
      const next = connection.generation.getSnapshot()?.id
      const lost = generation !== undefined && next === undefined
      generation = next
      if (lost && !stopped) pauseConnection?.()
      if (next !== undefined && !stopped) resumeConnection()
    })
    const offAmbient = ambientStore.subscribe(syncSoftSleep)
    const offCompanionFactors = companionFactorsStore.subscribe(syncSoftSleep)
    const offCollectionName = petCollection.subscribe(syncSoftSleep)
    const offSelectedName = selectedPet.subscribe(syncSoftSleep)
    companionStateListeners.add(syncSoftSleep)
    const onDesktopInteractionSync = (
      targetPetId: string | undefined,
      config: { edgePeekEnabled: boolean; windowSupervisorEnabled: boolean },
    ): void => {
      if (targetPetId !== undefined) {
        bridges.get(targetPetId)?.handle.setDesktopInteraction?.(config)
        return
      }
      for (const { handle } of bridges.values()) {
        handle.setDesktopInteraction?.(config)
      }
    }
    desktopInteractionListeners.add(onDesktopInteractionSync)
    const idleSleepTimer = setInterval(syncSoftSleep, 30_000)
    const sanitizeExplainText = (value: unknown, maxChars: number): string | undefined => {
      if (typeof value !== 'string') return undefined
      let cleaned = ''
      for (const ch of value) {
        const code = ch.codePointAt(0) ?? 0
        cleaned += code <= 0x1f || code === 0x7f ? ' ' : ch
      }
      const normalized = Array.from(cleaned.replace(/\s+/g, ' ').trim()).slice(0, maxChars).join('')
      return normalized.length > 0 ? normalized : undefined
    }
    const parseExplainReaction = (event: Event): PetExplainReactionInput | undefined => {
      const raw: unknown = (event as CustomEvent<unknown>).detail
      if (typeof raw !== 'object' || raw === null) return undefined
      const record = raw as Record<string, unknown>
      const kind = record.kind
      if (kind !== 'explored' && kind !== 'aha' && kind !== 'confused') return undefined
      const normalizedTopic = sanitizeExplainText(record.topic, 32)
      if (normalizedTopic === undefined) return undefined
      const normalizedTitle = sanitizeExplainText(record.title, 48)
      const normalizedDetail = sanitizeExplainText(record.detail, 96)
      const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim().length > 0
        ? record.sessionId.trim()
        : undefined
      const callId = typeof record.callId === 'string' && record.callId.trim().length > 0
        ? record.callId.trim()
        : undefined
      return {
        kind,
        topic: normalizedTopic,
        ...(normalizedTitle === undefined ? {} : { title: normalizedTitle }),
        ...(normalizedDetail === undefined ? {} : { detail: normalizedDetail }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(callId === undefined ? {} : { callId }),
      }
    }
    const onExplainReaction = (event: Event): void => {
      if (stopped || panicHidden || isSilent()) return
      const parsed = parseExplainReaction(event)
      if (parsed === undefined) return
      const ordered: PetBridgeHandle[] = []
      if (selectedId !== undefined) {
        const primary = bridges.get(selectedId)
        if (primary !== undefined) ordered.push(primary.handle)
      }
      for (const [id, entry] of bridges) {
        if (id !== selectedId) ordered.push(entry.handle)
      }
      for (const handle of ordered) {
        if (handle.notifyExplainReaction?.(parsed) === true) break
      }
    }
    const onPanicHide = (event: Event): void => {
      const detail = (event as CustomEvent<{ hidden?: boolean } | null | undefined>).detail
      panicHidden = Boolean(detail?.hidden)
      for (const { handle } of bridges.values()) {
        handle.setPanicHidden?.(panicHidden)
        if (panicHidden) handle.setSoftSleep?.(false)
      }
      if (!panicHidden) syncSoftSleep()
    }
    const dispatchBridgeAffect = (mood: PetChatAffectMood, intensity: number): void => {
      if (stopped || panicHidden || isSilent() || mood === 'neutral') return
      for (const { handle } of bridges.values()) {
        handle.notifyChatAffect?.(mood, intensity)
      }
    }
    chatAffectListeners.add(dispatchBridgeAffect)
    if (typeof window !== 'undefined') {
      window.addEventListener('avenlo:panic-hide-pet', onPanicHide)
      window.addEventListener('avenlo-explain:reaction', onExplainReaction)
    }
    return async () => {
      stopped = true
      chatAffectListeners.delete(dispatchBridgeAffect)
      offReset()
      offGeneration()
      offAmbient()
      offCompanionFactors()
      offCollectionName()
      offSelectedName()
      companionStateListeners.delete(syncSoftSleep)
      desktopInteractionListeners.delete(onDesktopInteractionSync)
      clearInterval(idleSleepTimer)
      if (typeof window !== 'undefined') {
        window.removeEventListener('avenlo:panic-hide-pet', onPanicHide)
        window.removeEventListener('avenlo-explain:reaction', onExplainReaction)
      }
      desired.clear()
      reminderTargets.clear()
      reminderClient?.refresh()
      collectionAbort?.abort()
      legacyAbort?.abort()
      selectionAbort?.abort()
      selectionGeneration++
      for (const controller of recovering.values()) controller.abort()
      for (const controller of startupSyncControllers.values()) controller.abort()
      startupSyncControllers.clear()
      const pending = [...retiring.values(), ...[...bridges.values()].map(entry => entry.handle.dispose())]
      bridges.clear(); tokens.clear()
      const results = await Promise.allSettled(pending)
      const errors: unknown[] = []
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
      try { await voiceCoordinator?.dispose() } catch (error) { errors.push(error) }
      if (errors.length > 0) throw new AggregateError(errors, 'Pet bridge cleanup failed')
    }
  })
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: PET_PANEL_ID, order: 40, locale: NS, label: () => t('navigation'),
    inject: (): PetPageInjected => ({
      configure: remote.configure, importAppearance: remote.importAppearance, play: remote.play, stop: remote.stop,
      ...(listCustomAppearances === undefined || removeCustomAppearance === undefined ? {} : {
        listCustomAppearances: signal => unwrap(listCustomAppearances(signal)),
        removeCustomAppearance: (id, version, signal) => unwrap(removeCustomAppearance(id, version, signal)),
      }),
      previewAsset: (petId, id, version, name, signal) => collectionStatus.getSnapshot() === 'legacy'
        ? remote.asset(id, version, name, signal) : unwrap(owner.assetPet(petId, id, version, name, signal)),
      importBuiltinPetAppearance: (petId, expected, signal) => unwrap(owner.importBuiltinPetAppearance(petId, expected, signal)),
      selectPet, retryCollection: () => { retryCollection() },
      addPet: (template, name, expected, signal) => unwrap(owner.addPet(template, name, expected, signal)),
      removePet: async (id, expected, signal) => { await unwrap(owner.removePet(id, expected, signal)) },
      configurePet: (id, update, expected, signal) => unwrap(owner.configurePet(id, update, expected, signal)),
      importPetAppearance: (id, manifest, files, expected, signal) => unwrap(owner.importPetAppearance(id, manifest, files,
        expected, signal)),
      playPet: (id, name, revision, signal) => unwrap(owner.playPet(id, name, revision, signal)),
      stopPet: (id, signal) => unwrap(owner.stopPet(id, signal)),
      ...(previewOrganizeFilesFn === undefined ? {} : {
        previewOrganizeFiles: (request, signal) => unwrap(previewOrganizeFilesFn({
          ...(request.petId === undefined ? {} : { petId: request.petId }),
          paths: request.paths,
          ...(request.warehouseDir === undefined ? {} : { warehouseDir: request.warehouseDir }),
          ...(request.rules === undefined ? {} : { rules: request.rules }),
        }, signal)),
      }),
      ...(listOrganizedEntriesFn === undefined ? {} : {
        listOrganizedEntries: (request, signal) => unwrap(listOrganizedEntriesFn(
          request === undefined
            ? undefined
            : {
              ...(request.limit === undefined ? {} : { limit: request.limit }),
              ...(request.status === undefined ? {} : { status: request.status }),
              ...(request.category === undefined ? {} : { category: request.category }),
            },
          signal,
        )),
      }),
      ...(listOrganizeCategoriesFn === undefined ? {} : {
        listOrganizeCategories: signal => unwrap(listOrganizeCategoriesFn(signal)),
      }),
      ...(openOrganizedEntryFn === undefined ? {} : {
        openOrganizedEntry: (request, signal) => unwrap(openOrganizedEntryFn({ entryId: request.entryId }, signal)),
      }),
      ...(refileOrganizedEntryFn === undefined ? {} : {
        refileOrganizedEntry: (request, signal) => unwrap(refileOrganizedEntryFn({
          ...(request.petId === undefined ? {} : { petId: request.petId }),
          entryId: request.entryId,
          category: request.category,
          ...(request.warehouseDir === undefined ? {} : { warehouseDir: request.warehouseDir }),
        }, signal)),
      }),
      ...(undoOrganizedEntryFn === undefined ? {} : {
        undoOrganizedEntry: (request, signal) => unwrap(undoOrganizedEntryFn({ entryId: request.entryId }, signal)),
      }),
      setProactiveSettings: async (request, signal) => {
        const result = await unwrap(proactiveReader.setProactiveSettings({
          ...(request.petId === undefined ? {} : { petId: request.petId }),
          ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
          ...(request.vibePreset === undefined ? {} : { vibePreset: request.vibePreset }),
          ...(request.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: request.ambientSightEnabled }),
          ...(request.voiceEnabled === undefined ? {} : { voiceEnabled: request.voiceEnabled }),
          ...(request.voiceHotkey === undefined ? {} : { voiceHotkey: request.voiceHotkey }),
          ...(request.desktopWatchEnabled === undefined ? {} : { desktopWatchEnabled: request.desktopWatchEnabled }),
          ...(request.warehouseDir === undefined ? {} : { warehouseDir: request.warehouseDir }),
          ...(request.organizeRules === undefined ? {} : { organizeRules: request.organizeRules }),
          ...(request.edgePeekEnabled === undefined ? {} : { edgePeekEnabled: request.edgePeekEnabled }),
          ...(request.windowSupervisorEnabled === undefined ? {} : { windowSupervisorEnabled: request.windowSupervisorEnabled }),
        }, signal))
        const resultRecord = result as {
          ok?: unknown
          enabled?: unknown
          vibePreset?: unknown
          ambientSightEnabled?: unknown
          voiceEnabled?: unknown
          voiceHotkey?: unknown
          desktopWatchEnabled?: unknown
          warehouseDir?: unknown
          organizeRules?: unknown
          edgePeekEnabled?: unknown
          windowSupervisorEnabled?: unknown
          dailyMaxTurns?: unknown
          dailyMaxTokens?: unknown
        }
        if (resultRecord.ok === false) {
          throw new Error('pet: proactive settings update rejected')
        }
        const voiceTargetId = request.petId ?? selectedId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
        if (voiceTargetId !== undefined) {
          if (typeof resultRecord.voiceEnabled === 'boolean') {
            proactiveVoiceByPet.set(voiceTargetId, resultRecord.voiceEnabled)
          } else if (request.vibePreset === 'focus-silent') {
            proactiveVoiceByPet.set(voiceTargetId, false)
          } else if (request.voiceEnabled !== undefined) {
            proactiveVoiceByPet.set(voiceTargetId, request.voiceEnabled)
          }
        }
        const nextHotkey = typeof resultRecord.voiceHotkey === 'string'
          ? resultRecord.voiceHotkey
          : request.voiceHotkey
        if (nextHotkey !== undefined && nextHotkey !== currentVoiceHotkey) {
          currentVoiceHotkey = nextHotkey
          void desktop?.setVoiceHotkey?.(nextHotkey).catch(() => {})
        }
        const prevDesktopCache = voiceTargetId === undefined ? undefined : desktopInteractionByPet.get(voiceTargetId)
        const resolvedEdgePeek = typeof resultRecord.edgePeekEnabled === 'boolean'
          ? resultRecord.edgePeekEnabled
          : request.edgePeekEnabled ?? prevDesktopCache?.edgePeekEnabled
        const resolvedWindowSupervisor = typeof resultRecord.windowSupervisorEnabled === 'boolean'
          ? resultRecord.windowSupervisorEnabled
          : request.windowSupervisorEnabled ?? prevDesktopCache?.windowSupervisorEnabled
        if (resolvedEdgePeek !== undefined || resolvedWindowSupervisor !== undefined) {
          publishDesktopInteraction(voiceTargetId, {
            edgePeekEnabled: resolvedEdgePeek ?? false,
            windowSupervisorEnabled: resolvedWindowSupervisor ?? false,
          })
        }
        const patchViewProactive = (view: PetView): PetView => {
          const prevProactive = view.profile.proactiveChat
          const nextVibe = resultRecord.vibePreset === 'focus-silent'
            || resultRecord.vibePreset === 'quiet-companion'
            || resultRecord.vibePreset === 'normal-buddy'
            || resultRecord.vibePreset === 'chatty-clingy'
            ? resultRecord.vibePreset
            : request.vibePreset ?? prevProactive?.vibePreset
          const nextEnabled = typeof resultRecord.enabled === 'boolean'
            ? resultRecord.enabled
            : request.enabled ?? prevProactive?.enabled ?? false
          const nextVoice = typeof resultRecord.voiceEnabled === 'boolean'
            ? resultRecord.voiceEnabled
            : request.vibePreset === 'focus-silent'
              ? false
              : request.voiceEnabled ?? prevProactive?.voiceEnabled
          const nextVoiceHotkey = typeof resultRecord.voiceHotkey === 'string'
            ? resultRecord.voiceHotkey
            : request.voiceHotkey ?? prevProactive?.voiceHotkey
          const nextAmbient = typeof resultRecord.ambientSightEnabled === 'boolean'
            ? resultRecord.ambientSightEnabled
            : request.ambientSightEnabled ?? view.profile.ambientSightEnabled
          const prevDesktop = view.profile.desktopInteraction
          const nextDesktopWatch = typeof resultRecord.desktopWatchEnabled === 'boolean'
            ? resultRecord.desktopWatchEnabled
            : request.desktopWatchEnabled ?? prevDesktop?.desktopWatchEnabled
          const nextWarehouseDir = typeof resultRecord.warehouseDir === 'string'
            ? resultRecord.warehouseDir
            : request.warehouseDir ?? prevDesktop?.warehouseDir
          const nextOrganizeRules = isOrganizeUserRules(resultRecord.organizeRules)
            ? resultRecord.organizeRules
            : request.organizeRules ?? prevDesktop?.organizeRules
          const nextEdgePeek = typeof resultRecord.edgePeekEnabled === 'boolean'
            ? resultRecord.edgePeekEnabled
            : request.edgePeekEnabled ?? prevDesktop?.edgePeekEnabled
          const nextWindowSupervisor = typeof resultRecord.windowSupervisorEnabled === 'boolean'
            ? resultRecord.windowSupervisorEnabled
            : request.windowSupervisorEnabled ?? prevDesktop?.windowSupervisorEnabled
          const hasDesktop = prevDesktop !== undefined
            || nextDesktopWatch !== undefined
            || nextWarehouseDir !== undefined
            || nextOrganizeRules !== undefined
            || nextEdgePeek !== undefined
            || nextWindowSupervisor !== undefined
          return {
            ...view,
            profile: {
              ...view.profile,
              ...(nextAmbient === undefined ? {} : { ambientSightEnabled: nextAmbient }),
              ...(hasDesktop ? {
                desktopInteraction: {
                  ...(prevDesktop ?? {}),
                  ...(nextDesktopWatch === undefined ? {} : { desktopWatchEnabled: nextDesktopWatch }),
                  ...(nextWarehouseDir === undefined ? {} : { warehouseDir: nextWarehouseDir }),
                  ...(nextOrganizeRules === undefined ? {} : { organizeRules: nextOrganizeRules }),
                  ...(nextEdgePeek === undefined ? {} : { edgePeekEnabled: nextEdgePeek }),
                  ...(nextWindowSupervisor === undefined ? {} : { windowSupervisorEnabled: nextWindowSupervisor }),
                },
              } : {}),
              proactiveChat: {
                ...(prevProactive ?? {}),
                enabled: nextEnabled,
                vibePreset: nextVibe ?? 'normal-buddy',
                ...(nextVoice === undefined ? {} : { voiceEnabled: nextVoice }),
                ...(nextVoiceHotkey === undefined ? {} : { voiceHotkey: nextVoiceHotkey }),
                ...(typeof resultRecord.dailyMaxTurns === 'number' ? { dailyMaxTurns: resultRecord.dailyMaxTurns } : {}),
                ...(typeof resultRecord.dailyMaxTokens === 'number' ? { dailyMaxTokens: resultRecord.dailyMaxTokens } : {}),
              },
            },
          }
        }
        const resolveNextVibe = (): PetVibePreset | undefined => {
          if (resultRecord.vibePreset === 'focus-silent'
            || resultRecord.vibePreset === 'quiet-companion'
            || resultRecord.vibePreset === 'normal-buddy'
            || resultRecord.vibePreset === 'chatty-clingy') {
            return resultRecord.vibePreset
          }
          return request.vibePreset
        }
        const appliedVibe = resolveNextVibe()
        const vibeTargetId = request.petId ?? selectedId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
        if (vibeTargetId !== undefined && appliedVibe !== undefined && petVibePresets.get(vibeTargetId) !== appliedVibe) {
          petVibePresets.set(vibeTargetId, appliedVibe)
          notifyCompanionState()
        }
        if (!supportsCollection) {
          const currentLegacy = petView.getSnapshot()
          if (currentLegacy !== undefined) {
            petView.set(patchViewProactive(currentLegacy))
          }
        } else {
          const targetPetId = request.petId ?? selectedId
          const currentSelected = selectedPet.getSnapshot()
          if (currentSelected !== undefined && (targetPetId === undefined || currentSelected.petId === targetPetId)) {
            selectedPet.set({ petId: currentSelected.petId, view: patchViewProactive(currentSelected.view) })
          }
        }
        return result
      },
      previewStartupGreeting: async (text, signal, petId) => {
        if (!canPlayPetSpeech()) throw new Error(t('startupPreviewBlocked'))
        const controller = new AbortController()
        const off = desktop?.subscribe((event) => {
          const eventPetId = event.petId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
          if (eventPetId !== petId) return
          if (event.type === 'stop-request' || event.type === 'hide-request' || event.type === 'closed'
            || event.type === 'action-request' || event.type === 'prepared'
            || (event.type === 'sleep-state' && event.sleeping)
            || (event.type === 'visibility-state' && !event.visible)) controller.abort()
        })
        const previewSignal = AbortSignal.any([signal, controller.signal])
        const playback = { started: false }
        try {
          await petSpeech(text, previewSignal, () => { playback.started = true }, undefined, 'preview')
          previewSignal.throwIfAborted()
        } catch {
          signal.throwIfAborted()
          if (!canPlayPetSpeech()) throw new Error(t('startupPreviewBlocked'))
          if (controller.signal.aborted) throw new Error(t('startupPreviewCancelled'))
          throw new Error(t('startupPreviewFailed'))
        } finally { off?.() }
        if (!playback.started) throw new Error(t('startupPreviewBlocked'))
      },
      desktopAvailable: desktop !== undefined,
      isWebCarrier: desktop !== undefined && desktopApi() === undefined,
      companionName: {
        getSnapshot: () => companionNameStore.getSnapshot(), subscribe: listener => companionNameStore.subscribe(listener),
      },
      hooks: {
        startupGreetingStatus: startupStatuses,
        desktopError: {
          getSnapshot: () => desktopError.getSnapshot(), subscribe: listener => desktopError.subscribe(listener),
        },
        petView: {
          getSnapshot: () => petView.getSnapshot(), subscribe: listener => petView.subscribe(listener),
        },
        petCollection: {
          getSnapshot: () => petCollection.getSnapshot(), subscribe: listener => petCollection.subscribe(listener),
        },
        collectionStatus: {
          getSnapshot: () => collectionStatus.getSnapshot(), subscribe: listener => collectionStatus.subscribe(listener),
        },
        selectedPet: {
          getSnapshot: () => selectedPet.getSnapshot(), subscribe: listener => selectedPet.subscribe(listener),
        },
      },
    }),
  }, PetPage))
}

/**
 * Read the optional desktop pet API exposed by the native shell.
 * @returns The carrier API when the shell exposes its required methods.
 */
export function desktopApi(): PetDesktopApi | undefined {
  const shell: unknown = Reflect.get(globalThis, 'dshDesktop')
  if (shell === null || typeof shell !== 'object') return undefined
  const pet: unknown = Reflect.get(shell, 'pet')
  const methods = ['open', 'hide', 'present', 'activate', 'discard', 'command', 'subscribe', 'notice']
  if (pet === null || typeof pet !== 'object' || !methods.every(name => typeof Reflect.get(pet, name) === 'function')) return undefined
  // The existing trusted preload owns the signatures; partial/older carriers stay unavailable.
  return pet as PetDesktopApi
}
