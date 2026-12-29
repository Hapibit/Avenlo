/** Source-safe registration boundary for owner controls and native projection. */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  callOptionalMethod,
  getOptionalMethod,
  pickDefined,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetChatAffectMood, PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetCompanionState,
  PetCustomAppearance,
  PetVibePreset,
  PetView,
  ReminderLease,
  ReminderVersion,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-avenlo-pet/remote'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LEGACY_PET_ID, type PetVoiceControl } from './desktop-bridge.ts'
import { NS, zh, en } from './locales.ts'
import {
  registerPetBridgeLifecycle,
  type DesktopInteractionConfig,
  type PetMountRuntimeState,
} from './mount-bridge-lifecycle.ts'
import { mountCompanionState, type AmbientSnapshot } from './mount-companion.ts'
import { isPetVibePreset, patchViewProactive } from './mount-helpers.ts'
import { buildPetOrganizerInjected } from './mount-organizer.ts'
import {
  createPetBridgeRemotes,
  queryOwnerBalance,
  replyValue,
  toReadonlyHook,
} from './mount-remote.ts'
import { createPetSessionHelpers } from './mount-session.ts'
import { createPetSpeechController } from './mount-speech.ts'
import { createVoiceSettingsReadinessCache } from './pet-asr-stream.ts'
import { PetPage, PET_PANEL_ID } from './PetPage.tsx'
import { registerPetToolViews } from './pet-toolviews.tsx'
import { reminderText } from './todo-policy.ts'
import {
  createReminderTargets,
  installReminderAudioUnlock,
  resetReminderAudioContext,
  startTodoReminderClient,
} from './todo-reminder-client.ts'
import type {
  PetCollectionStatus,
  PetCollectionView,
  PetPageInjected,
  SelectedPetView,
  StartupGreetingStatus,
} from './types.ts'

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
    const ui = ctx.inject(['remote:avenloPet'], (child) => { registerUi(child, desktop) })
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

function registerUi(ctx: Context, desktop: PetDesktopApi | undefined): void {
  const ignoreOptional = (scope: string) => (error: unknown): void => {
    ctx.logger.debug('%s: %s', scope, error)
  }
  ctx.effect(() => ctx.locale.register(NS, { zh, en }))
  ctx.effect(() => installReminderAudioUnlock())
  const t = ctx.locale.bind(NS)
  const voiceSettingsReadiness = createVoiceSettingsReadinessCache(() => t('webPttNeedsBailianKey'))
  ctx.effect(() => {
    voiceSettingsReadiness.prefetch()
    return () => { voiceSettingsReadiness.dispose() }
  })

  const owner = ctx.remote.avenloPet
  const hasOwnerMethod = (name: string): boolean => getOptionalMethod(owner, name) !== undefined
  const runtimeState: PetMountRuntimeState = {
    stopped: false,
    selectedId: undefined,
    activeOwnerToken: undefined,
    reminderClient: undefined,
  }

  const { remote, scopedRemote } = createPetBridgeRemotes({
    owner,
    hasOwnerMethod,
    ignoreOptional,
    getSelectedId: () => runtimeState.selectedId,
  })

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

  const sessionHelpers = createPetSessionHelpers({ ctx, desktop, remote, ignoreOptional })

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
  const queryBalance = (signal: AbortSignal): Promise<string | null> => queryOwnerBalance(owner, signal)

  const startupGreetedPets = new Set<string>()
  const startupStatuses = createSnapshotStore<Readonly<Record<string, StartupGreetingStatus>>>({})
  const ambientStore = createSnapshotStore<AmbientSnapshot>({ resting: 'awake', windowKey: '' })
  const companionFactorsStore = createSnapshotStore<Omit<PetCompanionState, 'resting'>>({})
  const companionNameStore = createSnapshotStore<string | undefined>(undefined)
  const panicHiddenStore = createSnapshotStore<boolean>(false)

  const petVibePresets = new Map<string, PetVibePreset>()
  const desktopInteractionByPet = new Map<string, DesktopInteractionConfig>()
  const desktopInteractionListeners = new Set<(targetPetId: string | undefined, config: DesktopInteractionConfig) => void>()
  const publishDesktopInteraction = (targetPetId: string | undefined, config: DesktopInteractionConfig): void => {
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

  const companion = mountCompanionState({
    ctx,
    t,
    isStopped: () => runtimeState.stopped,
    activityChanged,
    emitChatAffect,
    notifyCompanionState,
    panicHiddenStore,
    ambientStore,
    companionFactorsStore,
    companionNameStore,
  })

  const proactiveVoiceByPet = new Map<string, boolean>()
  let currentVoiceHotkey: string | undefined
  const syncProactiveVoiceFromView = (petId: string, frame: PetView): void => {
    const cfg = frame.profile.proactiveChat
    const desiredHotkey = typeof cfg?.voiceHotkey === 'string'
      ? cfg.voiceHotkey.trim()
      : 'Alt+Space'
    if (desiredHotkey !== currentVoiceHotkey) {
      currentVoiceHotkey = desiredHotkey
      void desktop?.setVoiceHotkey?.(desiredHotkey).catch(ignoreOptional('setVoiceHotkey degraded'))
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
    if (companion.isSilent()) return false
    const activity = voice()?.activity
    return activity === undefined || (activity.idle && !activity.muted && activity.stopState === 'clear')
  }

  const { playReminderWithPreempt, petSpeech, previewStartupGreeting } = createPetSpeechController({
    remote,
    desktop,
    t,
    canPlayPetSpeech,
    watchActivity,
    supportsCollection,
    ignoreOptional,
  })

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
      target: () => reminderTargets.select(runtimeState.selectedId, runtimeState.activeOwnerToken),
      systemTarget: () => companion.isSilent() ? undefined : reminderTargets.systemOwner(runtimeState.activeOwnerToken),
      available: target => target.ownerToken === runtimeState.activeOwnerToken && reminderTargets.valid(target),
      list: async signal => await replyValue(owner.listTodos(signal)),
      acquire: (version, duration, signal) => replyValue(acquireFn(version, duration, signal)),
      validate: (lease, signal) => replyValue(validateFn(lease, signal)),
      confirm: (lease, signal) => replyValue(confirmFn(lease, signal)),
      release: (lease, signal) => replyValue(releaseFn(lease, signal)),
      formatReminder: (todo, snapshot) => reminderText(todo, snapshot, t),
      ...(typeof synthesizeFn === 'function' ? { synthesize: (text: string, signal: AbortSignal) => replyValue(synthesizeFn(text, signal)) } : {}),
      canPlayVoice: () => {
        if (companion.isSilent()) return false
        const activity = voice()?.activity
        return activity?.idle === true && !activity.muted && activity.stopState === 'clear'
      },
      subscribeVoice: (listener) => {
        return voice()?.subscribeActivity === undefined ? undefined : watchActivity(listener)
      },
      play: playReminderWithPreempt,
      onVoiceOutcome: (outcome) => { if (outcome === 'failed') ctx.logger.warn('待办提醒语音未完成播放') },
      onError: (error) => { ctx.logger.error(error) },
    })
    runtimeState.reminderClient = client
    const offDesktop = desktop.subscribe((event) => {
      if (event.ownerToken !== runtimeState.activeOwnerToken) return
      reminderTargets.event(event)
      client.refresh()
    })
    const offSelection = selectedPet.subscribe(() => { client.refresh() })
    const offActivity = watchActivity(() => { client.refresh() })
    return () => {
      offDesktop()
      offSelection()
      offActivity()
      client.dispose()
      if (runtimeState.reminderClient === client) runtimeState.reminderClient = undefined
    }
  })

  const { selectPet, retryCollection } = registerPetBridgeLifecycle({
    ctx,
    owner,
    desktop,
    t,
    supportsCollection,
    hasOwnerMethod,
    ignoreOptional,
    remote,
    scopedRemote,
    sessionHelpers,
    companion,
    voice,
    watchActivity,
    queryBalance,
    petSpeech,
    voiceSettingsReadiness,
    reminderTargets,
    runtimeState,
    petView,
    petCollection,
    collectionStatus,
    selectedPet,
    startupStatuses,
    ambientStore,
    companionFactorsStore,
    panicHiddenStore,
    failures,
    markFailure,
    clearFailure,
    reportBridgeError,
    startupGreetedPets,
    petVibePresets,
    proactiveVoiceByPet,
    syncProactiveVoiceFromView,
    desktopInteractionByPet,
    desktopInteractionListeners,
    publishDesktopInteraction,
    companionStateListeners,
    chatAffectListeners,
  })

  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: PET_PANEL_ID,
  }, PetCompanionNavIcon))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: PET_PANEL_ID, order: 40, locale: NS, label: () => t('navigation'),
    inject: (): PetPageInjected => ({
      configure: remote.configure, importAppearance: remote.importAppearance, play: remote.play, stop: remote.stop,
      ...(hasOwnerMethod('listCustomAppearances') && hasOwnerMethod('removeCustomAppearance') ? {
        listCustomAppearances: async signal => (await callOptionalMethod<PetCustomAppearance[]>(owner, 'listCustomAppearances', signal)) ?? [],
        removeCustomAppearance: async (id, version, signal) => {
          await callOptionalMethod(owner, 'removeCustomAppearance', id, version, signal)
        },
      } : {}),
      previewAsset: (petId, id, version, name, signal) => collectionStatus.getSnapshot() === 'legacy'
        ? remote.asset(id, version, name, signal) : replyValue(owner.assetPet(petId, id, version, name, signal)),
      importBuiltinPetAppearance: (petId, expected, signal) => replyValue(owner.importBuiltinPetAppearance(petId, expected, signal)),
      selectPet,
      retryCollection,
      addPet: (template, name, expected, signal) => replyValue(owner.addPet(template, name, expected, signal)),
      removePet: async (id, expected, signal) => { await replyValue(owner.removePet(id, expected, signal)) },
      configurePet: (id, update, expected, signal) => replyValue(owner.configurePet(id, update, expected, signal)),
      importPetAppearance: (id, manifest, files, expected, signal) =>
        replyValue(owner.importPetAppearance(id, manifest, files, expected, signal)),
      playPet: (id, name, revision, signal) => replyValue(owner.playPet(id, name, revision, signal)),
      stopPet: (id, signal) => replyValue(owner.stopPet(id, signal)),
      ...buildPetOrganizerInjected(owner, hasOwnerMethod),
      setProactiveSettings: async (request, signal) => {
        type ProactiveSettingsReply = Awaited<ReturnType<NonNullable<PetPageInjected['setProactiveSettings']>>>
        const result = await callOptionalMethod<ProactiveSettingsReply>(
          owner,
          'setProactiveSettings',
          pickDefined({ ...request }),
          signal,
        )
        if (!result || typeof result !== 'object' || Array.isArray(result) || !result.ok) {
          throw new Error('pet: proactive settings update rejected')
        }
        const voiceTargetId = request.petId ?? runtimeState.selectedId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
        if (voiceTargetId !== undefined) {
          if (typeof result.voiceEnabled === 'boolean') {
            proactiveVoiceByPet.set(voiceTargetId, result.voiceEnabled)
          } else if (request.vibePreset === 'focus-silent') {
            proactiveVoiceByPet.set(voiceTargetId, false)
          } else if (request.voiceEnabled !== undefined) {
            proactiveVoiceByPet.set(voiceTargetId, request.voiceEnabled)
          }
        }
        const rawNextHotkey = typeof result.voiceHotkey === 'string' ? result.voiceHotkey : request.voiceHotkey
        const nextHotkey = rawNextHotkey === undefined ? undefined : rawNextHotkey.trim()
        if (nextHotkey !== undefined && nextHotkey !== currentVoiceHotkey) {
          currentVoiceHotkey = nextHotkey
          void desktop?.setVoiceHotkey?.(nextHotkey).catch(ignoreOptional('setVoiceHotkey degraded'))
        }
        const prevDesktopCache = voiceTargetId === undefined ? undefined : desktopInteractionByPet.get(voiceTargetId)
        const resolvedEdgePeek = typeof result.edgePeekEnabled === 'boolean'
          ? result.edgePeekEnabled
          : request.edgePeekEnabled ?? prevDesktopCache?.edgePeekEnabled
        const resolvedWindowSupervisor = typeof result.windowSupervisorEnabled === 'boolean'
          ? result.windowSupervisorEnabled
          : request.windowSupervisorEnabled ?? prevDesktopCache?.windowSupervisorEnabled
        if (resolvedEdgePeek !== undefined || resolvedWindowSupervisor !== undefined) {
          publishDesktopInteraction(voiceTargetId, {
            edgePeekEnabled: resolvedEdgePeek ?? false,
            windowSupervisorEnabled: resolvedWindowSupervisor ?? false,
          })
        }
        const appliedVibe = isPetVibePreset(result.vibePreset) ? result.vibePreset : request.vibePreset
        const vibeTargetId = request.petId ?? runtimeState.selectedId ?? (supportsCollection ? undefined : LEGACY_PET_ID)
        if (vibeTargetId !== undefined && appliedVibe !== undefined && petVibePresets.get(vibeTargetId) !== appliedVibe) {
          petVibePresets.set(vibeTargetId, appliedVibe)
          notifyCompanionState()
        }
        if (!supportsCollection) {
          const currentLegacy = petView.getSnapshot()
          if (currentLegacy !== undefined) {
            petView.set(patchViewProactive(currentLegacy, request, result))
          }
        } else {
          const targetPetId = request.petId ?? runtimeState.selectedId
          const currentSelected = selectedPet.getSnapshot()
          if (currentSelected !== undefined && (targetPetId === undefined || currentSelected.petId === targetPetId)) {
            selectedPet.set({ petId: currentSelected.petId, view: patchViewProactive(currentSelected.view, request, result) })
          }
        }
        return result
      },
      previewStartupGreeting,
      desktopAvailable: desktop !== undefined,
      isWebCarrier: desktop !== undefined && desktopApi() === undefined,
      companionName: toReadonlyHook(companionNameStore),
      panicHidden: toReadonlyHook(panicHiddenStore),
      resumeFromPanicSilence: companion.resumeFromPanicSilence,
      hooks: {
        startupGreetingStatus: startupStatuses,
        desktopError: toReadonlyHook(desktopError),
        petView: toReadonlyHook(petView),
        petCollection: toReadonlyHook(petCollection),
        collectionStatus: toReadonlyHook(collectionStatus),
        selectedPet: toReadonlyHook(selectedPet),
      },
    }),
  }, PetPage))
  registerPetToolViews(ctx)
}

function PetCompanionNavIcon({ size = 16 }: { readonly size?: number }) {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.9',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('circle', { cx: '4.8', cy: '11.5', r: '1.75' }),
    createElement('circle', { cx: '9.1', cy: '6.5', r: '1.75' }),
    createElement('circle', { cx: '14.9', cy: '6.5', r: '1.75' }),
    createElement('circle', { cx: '19.2', cy: '11.5', r: '1.75' }),
    createElement('path', {
      d: 'M8.6 14.6C9.5 13 10.7 12.2 12 12.2c1.3 0 2.5.8 3.4 2.4l1.1 1.8c.9 1.5-.2 3.4-2 3.4-1 0-1.6-.5-2.5-.5s-1.5.5-2.5.5c-1.8 0-2.9-1.9-2-3.4l1.1-1.8Z',
    }),
  )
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
  if (pet === null || typeof pet !== 'object' || !methods.every(name => getOptionalMethod(pet, name) !== undefined)) return undefined
  // The existing trusted preload owns the signatures; partial/older carriers stay unavailable.
  return pet as PetDesktopApi
}
