/** Desktop bridge lifecycle, collection/legacy stream reconciliation, and soft-sleep sync for `mount.ts`. */
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { callOptionalMethod, isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetChatAffectMood, PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetCompanionState, PetVibePreset, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  createPetVoiceCoordinator,
  LEGACY_PET_ID,
  startPetDesktopBridge,
  type PetBridgeHandle,
  type PetBridgeOptions,
  type PetBridgeRemote,
  type PetVoiceControl,
  type PetVoiceCoordinator,
} from './desktop-bridge.ts'
import type { NS } from './locales.ts'
import type { AmbientSnapshot, MountedCompanionHandle } from './mount-companion.ts'
import { parseExplainReaction } from './mount-helpers.ts'
import { replyValue, type PetOwnerRemote } from './mount-remote.ts'
import type { PetSessionHelpers } from './mount-session.ts'
import { startPetAsrStreamRecorder, type createVoiceSettingsReadinessCache } from './pet-asr-stream.ts'
import type { createReminderTargets, startTodoReminderClient } from './todo-reminder-client.ts'
import type {
  PetCollectionStatus,
  PetCollectionView,
  SelectedPetView,
  StartupGreetingStatus,
} from './types.ts'
import { petRetryDelays, petSlowRecoveryDelays, waitForPetRetry, watchPetWithRetry } from './watch-retry.ts'

export interface DesktopInteractionConfig {
  readonly edgePeekEnabled: boolean
  readonly windowSupervisorEnabled: boolean
}

export interface PetMountRuntimeState {
  stopped: boolean
  selectedId: string | undefined
  activeOwnerToken: string | undefined
  reminderClient: ReturnType<typeof startTodoReminderClient> | undefined
}

export interface RegisterPetBridgeLifecycleOptions {
  readonly ctx: Context
  readonly owner: PetOwnerRemote
  readonly desktop: PetDesktopApi | undefined
  readonly t: TranslateNS<typeof NS>
  readonly supportsCollection: boolean
  readonly hasOwnerMethod: (name: string) => boolean
  readonly ignoreOptional: (scope: string) => (error: unknown) => void
  readonly remote: PetBridgeRemote
  readonly scopedRemote: (petId: string, onView: (view: PetView) => void) => PetBridgeRemote
  readonly sessionHelpers: PetSessionHelpers
  readonly companion: MountedCompanionHandle
  readonly voice: () => PetVoiceControl | undefined
  readonly watchActivity: (listener: () => void) => () => void
  readonly queryBalance: (signal: AbortSignal) => Promise<string | null>
  readonly petSpeech: NonNullable<PetBridgeOptions['speech']>
  readonly voiceSettingsReadiness: ReturnType<typeof createVoiceSettingsReadinessCache>
  readonly reminderTargets: ReturnType<typeof createReminderTargets>
  readonly runtimeState: PetMountRuntimeState
  readonly petView: SnapshotStore<PetView | undefined>
  readonly petCollection: SnapshotStore<PetCollectionView | undefined>
  readonly collectionStatus: SnapshotStore<PetCollectionStatus>
  readonly selectedPet: SnapshotStore<SelectedPetView | undefined>
  readonly startupStatuses: SnapshotStore<Readonly<Record<string, StartupGreetingStatus>>>
  readonly ambientStore: SnapshotStore<AmbientSnapshot>
  readonly companionFactorsStore: SnapshotStore<Omit<PetCompanionState, 'resting'>>
  readonly panicHiddenStore: SnapshotStore<boolean>
  readonly failures: Set<string>
  readonly markFailure: (key: string) => void
  readonly clearFailure: (key: string) => void
  readonly reportBridgeError: (key: string, currentGeneration?: number, activatedGeneration?: number) => void
  readonly startupGreetedPets: Set<string>
  readonly petVibePresets: Map<string, PetVibePreset>
  readonly proactiveVoiceByPet: Map<string, boolean>
  readonly syncProactiveVoiceFromView: (petId: string, frame: PetView) => void
  readonly desktopInteractionByPet: Map<string, DesktopInteractionConfig>
  readonly desktopInteractionListeners: Set<(targetPetId: string | undefined, config: DesktopInteractionConfig) => void>
  readonly publishDesktopInteraction: (targetPetId: string | undefined, config: DesktopInteractionConfig) => void
  readonly companionStateListeners: Set<() => void>
  readonly chatAffectListeners: Set<(mood: PetChatAffectMood, intensity: number) => void>
}

export function registerPetBridgeLifecycle({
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
}: RegisterPetBridgeLifecycleOptions): {
  readonly selectPet: (petId: string, manual?: boolean) => void
  readonly retryCollection: () => void
} {
  let legacyAbort: AbortController | undefined
  let collectionAbort: AbortController | undefined
  let selectionAbort: AbortController | undefined
  let selectionGeneration = 0
  let voiceCoordinator: PetVoiceCoordinator | undefined
  const isStopped = (signal?: AbortSignal): boolean => runtimeState.stopped || signal?.aborted === true
  let retryFailedBridge: (petId: string) => void = () => {}
  let retryCollectionFn = (): void => {}

  const selectPet = (petId: string, manual = true): void => {
    if (runtimeState.stopped) return
    if (manual) retryFailedBridge(petId)
    if (collectionStatus.getSnapshot() !== 'ready') {
      runtimeState.selectedId = petId
      selectionAbort?.abort()
      selectionAbort = undefined
      selectionGeneration++
      selectedPet.set(undefined)
      return
    }
    if (runtimeState.selectedId === petId && selectionAbort !== undefined && !selectionAbort.signal.aborted) return
    selectionGeneration++
    const generation = selectionGeneration
    selectionAbort?.abort()
    selectedPet.set(undefined)
    runtimeState.selectedId = petId
    const controller = new AbortController()
    selectionAbort = controller
    void (async () => {
      try {
        for await (const frame of watchPetWithRetry(signal => owner.watchPet(petId, signal), controller.signal, 'Pet selection watch ended')) {
          if (isStopped(controller.signal) || generation !== selectionGeneration) return
          selectedPet.set({ petId, view: frame })
          clearFailure('selection')
        }
      } catch (error) {
        if (!isStopped(controller.signal) && generation === selectionGeneration) {
          ctx.logger.debug('pet selection watch failed: %s', error)
          selectedPet.set(undefined)
          markFailure('selection')
        }
      } finally {
        if (selectionAbort === controller) selectionAbort = undefined
      }
    })()
  }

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
        const detach = supportsCollection
          ? replyValue(owner.rendererPetDetached(petId, generation, combined))
          : remote.rendererDetached(generation, combined)
        return await Promise.race([detach, interrupted])
      } finally {
        clearTimeout(timer)
        if (abort !== undefined) combined.removeEventListener('abort', abort)
      }
    }

    let recoverBridge: (petId: string, immediate?: boolean) => void = () => {}
    const wokenWindows = new Set<string>()

    const syncSoftSleep = (): void => {
      const ambient = ambientStore.getSnapshot()
      const factors = companionFactorsStore.getSnapshot()
      const expression = companion.getExpression()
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
          const allow = wantRest
            && !panicHiddenStore.getSnapshot()
            && !wokenWindows.has(ambient.windowKey)
            && handle.isIdleEligible?.(now) === true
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
      if (runtimeState.stopped || desktop === undefined || (supportsCollection && runtimeState.activeOwnerToken === undefined)
        || !desired.has(petId) || bridges.has(petId)
        || retiring.has(petId) || recovering.has(petId) || failedGeneration.has(petId) || failedRetirement.has(petId)) return
      const token = Symbol(petId)
      const ownerToken = runtimeState.activeOwnerToken
      let lastGeneration: number | undefined
      let activatedGeneration: number | undefined
      let aliveSince: number | undefined
      tokens.set(petId, token)
      try {
        const handle = startPetDesktopBridge({
          ...(ownerToken === undefined ? {} : { petId, ownerToken }),
          remote: ownerToken === undefined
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
              runtimeState.reminderClient?.refresh()
            }),
          desktop,
          t,
          ...(voiceCoordinator === undefined ? {} : { voiceCoordinator }),
          speech: petSpeech,
          recordSpeechStream: async (opts) => {
            await voiceSettingsReadiness.ensureReady(opts?.signal)
            return startPetAsrStreamRecorder(opts)
          },
          recordSpeech: async (opts) => {
            const control = voice()
            if (typeof control?.recordUtterance !== 'function') {
              throw new Error('语音录音模块尚未就绪，请先启用语音模块~')
            }
            await voiceSettingsReadiness.ensureReady(opts?.signal)
            return control.recordUtterance(opts)
          },
          proactiveVoiceEnabled: () => proactiveVoiceByPet.get(petId) ?? true,
          onStartupStatus: (status) => { startupStatuses.set({ ...startupStatuses.getSnapshot(), [petId]: status }) },
          isSilent: companion.isSilent,
          startupExpressionState: companion.getStartupExpression,
          moodLabel: companion.moodLabel,
          watchActivity,
          startupGreetedPets,
          onSoftSleepWake,
          focusSessionOnQuickChat: false,
          failureText: t('desktopFailed'),
          actionFailedText: t('actionFailed'),
          sessionFailedText: '请先选择一个对话。',
          startChat: sessionHelpers.startChat,
          newSession: sessionHelpers.newSession,
          openSession: sessionHelpers.openSession,
          prefillComposer: sessionHelpers.prefillComposer,
          voice,
          queryBalance,
          currentSession: sessionHelpers.currentSession,
          watchSession: sessionHelpers.watchSession,
          onError: () => { if (tokens.get(petId) === token) reportBridgeError(petId, lastGeneration, activatedGeneration) },
          onAlive: () => {
            if (tokens.get(petId) === token) {
              activatedGeneration = lastGeneration
              aliveSince ??= performance.now()
              failedGeneration.delete(petId)
              clearFailure(petId)
            }
          },
        })
        bridges.set(petId, { token, handle })
        const cachedDesktop = desktopInteractionByPet.get(petId)
        if (cachedDesktop !== undefined) handle.setDesktopInteraction?.(cachedDesktop)
        if (hasOwnerMethod('getProactiveSettings')) {
          startupSyncControllers.get(petId)?.abort()
          const syncController = new AbortController()
          startupSyncControllers.set(petId, syncController)
          void callOptionalMethod(owner, 'getProactiveSettings', ownerToken === undefined ? {} : { petId }, syncController.signal)
            .then((settings) => {
              if (runtimeState.stopped || tokens.get(petId) !== token || syncController.signal.aborted || !isPlainRecord(settings)) return
              publishDesktopInteraction(petId, {
                edgePeekEnabled: settings.edgePeekEnabled === true,
                windowSupervisorEnabled: settings.windowSupervisorEnabled === true,
              })
            })
            .catch(ignoreOptional('optional startup desktop interaction sync'))
            .finally(() => {
              if (startupSyncControllers.get(petId) === syncController) startupSyncControllers.delete(petId)
            })
        }
        if (panicHiddenStore.getSnapshot()) handle.setPanicHidden?.(true)
        syncSoftSleep()
        const ended = (): void => {
          if (runtimeState.stopped || tokens.get(petId) !== token || !desired.has(petId)) return
          startupSyncControllers.get(petId)?.abort()
          startupSyncControllers.delete(petId)
          bridges.delete(petId)
          tokens.delete(petId)
          reminderTargets.remove(petId)
          runtimeState.reminderClient?.refresh()
          failedGeneration.set(petId, lastGeneration)
          markFailure(petId)
          if (aliveSince !== undefined && performance.now() - aliveSince >= 5000) retryCount.delete(petId)
          recoverBridge(petId)
        }
        void handle.done.then(ended, (error: unknown) => { ctx.logger.error(error); ended() })
      } catch (error) {
        tokens.delete(petId)
        markFailure(petId)
        ctx.logger.error(error)
        failedGeneration.set(petId, lastGeneration)
        recoverBridge(petId)
      }
    }

    recoverBridge = (petId: string, immediate = false): void => {
      if (runtimeState.stopped || !desired.has(petId) || bridges.has(petId) || retiring.has(petId) || recovering.has(petId)
        || !failedGeneration.has(petId)) return
      const attempt = retryCount.get(petId) ?? 0
      const delay = immediate ? 0 : (petRetryDelays[attempt] ?? petSlowRecoveryDelays[attempt - petRetryDelays.length])
      if (delay === undefined) return
      const controller = new AbortController(), generation = failedGeneration.get(petId)
      recovering.set(petId, controller)
      retryCount.set(petId, attempt + 1)
      void (async () => {
        let restart = false
        let retry = false
        try {
          if (delay > 0 && !await waitForPetRetry(delay, controller.signal)) return
          if (generation !== undefined && await releaseRenderer(petId, generation, controller.signal) === null) return
          restart = !isStopped(controller.signal) && desired.has(petId)
        } catch (error) {
          ctx.logger.debug('pet lease recovery watch interrupted: %s', error)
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
      clearFailure(petId)
      recovering.get(petId)?.abort()
      recovering.delete(petId)
      retryCount.delete(petId)
      recoverBridge(petId, true)
    }

    const retireBridge = (petId: string, reconnectingCollection = false): void => {
      startupSyncControllers.get(petId)?.abort()
      startupSyncControllers.delete(petId)
      recovering.get(petId)?.abort()
      recovering.delete(petId)
      const failedLease = failedGeneration.get(petId)
      if (reconnectingCollection && failedLease !== undefined) pendingLeaseReleases.set(petId, failedLease)
      failedGeneration.delete(petId)
      retryCount.delete(petId)
      const entry = bridges.get(petId)
      if (entry === undefined) { clearFailure(petId); return }
      bridges.delete(petId)
      petVibePresets.delete(petId)
      proactiveVoiceByPet.delete(petId)
      tokens.delete(petId)
      reminderTargets.remove(petId)
      runtimeState.reminderClient?.refresh()
      clearFailure(petId)
      const task = entry.handle.dispose(
        reconnectingCollection ? (generation) => { pendingLeaseReleases.set(petId, generation) } : undefined,
      ).catch((error: unknown) => {
        failedRetirement.add(petId)
        markFailure(`cleanup:${petId}`)
        ctx.logger.error(error)
      }).finally(() => {
        retiring.delete(petId)
        if (!runtimeState.stopped && desired.has(petId)) startBridge(petId)
      })
      retiring.set(petId, task)
    }

    let resumeConnection: () => void
    let pauseConnection: (() => void) | undefined
    let collectionRecoveryTimer: ReturnType<typeof setTimeout> | undefined
    const clearCollectionRecovery = (): void => {
      if (collectionRecoveryTimer !== undefined) {
        clearTimeout(collectionRecoveryTimer)
        collectionRecoveryTimer = undefined
      }
    }
    if (supportsCollection) {
      let collectionRecoveryAttempt = 0
      const scheduleCollectionRecovery = (): void => {
        if (runtimeState.stopped || collectionRecoveryTimer !== undefined) return
        const delay = petSlowRecoveryDelays[collectionRecoveryAttempt++]
        if (delay === undefined) return
        collectionRecoveryTimer = setTimeout(() => {
          collectionRecoveryTimer = undefined
          if (runtimeState.stopped || collectionStatus.getSnapshot() !== 'failed') return
          watchCollection()
        }, delay)
      }
      const suspendCollection = (): void => {
        clearCollectionRecovery()
        collectionAbort?.abort()
        collectionAbort = undefined
        collectionStatus.set('failed')
        petCollection.set(undefined)
        selectionAbort?.abort()
        selectionAbort = undefined
        selectionGeneration++
        selectedPet.set(undefined)
        clearFailure('selection')
        desired.clear()
        runtimeState.activeOwnerToken = undefined
        reminderTargets.clear()
        runtimeState.reminderClient?.refresh()
        for (const petId of bridges.keys()) retireBridge(petId, true)
        for (const petId of failedGeneration.keys()) retireBridge(petId, true)
        markFailure('collection')
      }
      const watchCollection = (): void => {
        if (runtimeState.stopped || collectionAbort !== undefined) return
        const controller = new AbortController()
        const expectedOwner = desktop?.currentOwner?.() ?? null
        let claimed = desktop === undefined
        let streamEnded = false
        const endedNormally = () => streamEnded
        let stage: 'stream' | 'cleanup' | 'claim' | 'apply' = 'stream'
        collectionAbort = controller
        collectionStatus.set('loading')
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
                runtimeState.activeOwnerToken = claim.ownerToken
                // The successor owner claim atomically revokes every old native window.
                for (const petId of failedRetirement) clearFailure(`cleanup:${petId}`)
                failedRetirement.clear()
                runtimeState.reminderClient?.refresh()
                voiceCoordinator = createPetVoiceCoordinator({
                  desktop,
                  ownerToken: claim.ownerToken,
                  t,
                  newSession: sessionHelpers.newSession,
                  currentSession: sessionHelpers.currentSession,
                  openSession: sessionHelpers.openSession,
                  voice,
                  watchActivity,
                  sessionFailedText: '请先选择一个对话。',
                  onError: () => { if (!runtimeState.stopped) ctx.logger.warn('桌宠语音通话操作未完成') },
                })
                claimed = true
              }
              if (desktop !== undefined && desktop.currentOwner?.() !== runtimeState.activeOwnerToken) {
                stage = 'claim'
                throw new Error('pet desktop owner was revoked')
              }
              stage = 'apply'
              const loading = collectionStatus.getSnapshot() === 'loading'
              const previous = new Set(desired)
              desired.clear()
              for (const pet of frame.pets) desired.add(pet.petId)
              petCollection.set(frame)
              collectionStatus.set('ready')
              collectionRecoveryAttempt = 0
              clearCollectionRecovery()
              for (const petId of bridges.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of recovering.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of failedGeneration.keys()) if (!desired.has(petId)) retireBridge(petId)
              for (const petId of desired) startBridge(petId)
              const curSelected = runtimeState.selectedId
              if (curSelected === undefined || (!desired.has(curSelected) && (loading || previous.has(curSelected)))) {
                const next = frame.pets[0]
                if (next === undefined) {
                  selectionAbort?.abort()
                  selectionAbort = undefined
                  selectionGeneration++
                  runtimeState.selectedId = undefined
                  selectedPet.set(undefined)
                } else selectPet(next.petId, false)
              } else if (!failures.has('selection') && (selectionAbort === undefined || selectionAbort.signal.aborted)) {
                selectPet(curSelected, false)
              }
              clearFailure('collection')
              stage = 'stream'
            }
          } catch (error) {
            if (!isStopped(controller.signal) && collectionAbort === controller) {
              console.warn(endedNormally() && stage === 'stream' ? '[avenlo-pet] collection stream ended' : `[avenlo-pet] collection ${stage} error`)
              collectionAbort = undefined
              suspendCollection()
              scheduleCollectionRecovery()
            } else {
              ctx.logger.debug('pet collection watch ended on stop/supersede: %s', error)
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
        collectionRecoveryAttempt = 0
        clearCollectionRecovery()
        if (collectionStatus.getSnapshot() === 'ready' && failedRetirement.size > 0) suspendCollection()
        if (collectionStatus.getSnapshot() === 'failed') watchCollection()
        if (failures.has('selection') && runtimeState.selectedId !== undefined) {
          clearFailure('selection')
          selectPet(runtimeState.selectedId, false)
        }
        for (const petId of [...bridges.keys()]) {
          if (failures.has(petId)) clearFailure(petId)
        }
        for (const petId of failedGeneration.keys()) retryFailedBridge(petId)
      }
      watchCollection()
    } else {
      const watchLegacy = (): void => {
        if (runtimeState.stopped || legacyAbort !== undefined) return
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
      resumeConnection = () => {
        watchLegacy()
        if (failures.has(LEGACY_PET_ID) && bridges.has(LEGACY_PET_ID)) clearFailure(LEGACY_PET_ID)
        retryFailedBridge(LEGACY_PET_ID)
      }
      watchLegacy()
    }
    retryCollectionFn = resumeConnection

    const offReset = ctx.on('connection/reset', resumeConnection)
    const connection = ctx.get('connection') as ConnectionHandle
    let generation = connection.generation.getSnapshot()?.id
    const offGeneration = connection.generation.subscribe(() => {
      const next = connection.generation.getSnapshot()?.id
      const lost = generation !== undefined && next === undefined
      generation = next
      if (lost && !runtimeState.stopped) pauseConnection?.()
      if (next !== undefined && !runtimeState.stopped) resumeConnection()
    })
    const offAmbient = ambientStore.subscribe(syncSoftSleep)
    const offCompanionFactors = companionFactorsStore.subscribe(syncSoftSleep)
    const offCollectionName = petCollection.subscribe(syncSoftSleep)
    const offSelectedName = selectedPet.subscribe(syncSoftSleep)
    companionStateListeners.add(syncSoftSleep)

    const onDesktopInteractionSync = (
      targetPetId: string | undefined,
      config: DesktopInteractionConfig,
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

    const onExplainReaction = (event: Event): void => {
      if (runtimeState.stopped || panicHiddenStore.getSnapshot() || companion.isSilent()) return
      const parsed = parseExplainReaction(event)
      if (parsed === undefined) return
      const ordered: PetBridgeHandle[] = []
      const currentSelected = runtimeState.selectedId
      if (currentSelected !== undefined) {
        const primary = bridges.get(currentSelected)
        if (primary !== undefined) ordered.push(primary.handle)
      }
      for (const [id, entry] of bridges) {
        if (id !== currentSelected) ordered.push(entry.handle)
      }
      for (const handle of ordered) {
        if (handle.notifyExplainReaction?.(parsed) === true) break
      }
    }

    const syncPanicHidden = (): void => {
      const hidden = panicHiddenStore.getSnapshot()
      for (const { handle } of bridges.values()) {
        handle.setPanicHidden?.(hidden)
        if (hidden) handle.setSoftSleep?.(false)
      }
      if (!hidden) syncSoftSleep()
    }
    const offPanicHidden = panicHiddenStore.subscribe(syncPanicHidden)
    const onPanicHide = (event: Event): void => {
      const detail = (event as CustomEvent<{ hidden?: boolean } | null | undefined>).detail
      const nextHidden = Boolean(detail?.hidden)
      if (panicHiddenStore.getSnapshot() === nextHidden) {
        syncPanicHidden()
        return
      }
      panicHiddenStore.set(nextHidden)
    }

    const dispatchBridgeAffect = (mood: PetChatAffectMood, intensity: number): void => {
      if (runtimeState.stopped || panicHiddenStore.getSnapshot() || companion.isSilent() || mood === 'neutral') return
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
      runtimeState.stopped = true
      chatAffectListeners.delete(dispatchBridgeAffect)
      offReset()
      offGeneration()
      offAmbient()
      offCompanionFactors()
      offCollectionName()
      offSelectedName()
      offPanicHidden()
      companionStateListeners.delete(syncSoftSleep)
      desktopInteractionListeners.delete(onDesktopInteractionSync)
      clearInterval(idleSleepTimer)
      clearCollectionRecovery()
      if (typeof window !== 'undefined') {
        window.removeEventListener('avenlo:panic-hide-pet', onPanicHide)
        window.removeEventListener('avenlo-explain:reaction', onExplainReaction)
      }
      desired.clear()
      reminderTargets.clear()
      runtimeState.reminderClient?.refresh()
      collectionAbort?.abort()
      legacyAbort?.abort()
      selectionAbort?.abort()
      selectionGeneration++
      for (const controller of recovering.values()) controller.abort()
      for (const controller of startupSyncControllers.values()) controller.abort()
      startupSyncControllers.clear()
      const pending = [...retiring.values(), ...[...bridges.values()].map(entry => entry.handle.dispose())]
      bridges.clear()
      tokens.clear()
      const results = await Promise.allSettled(pending)
      const errors: unknown[] = []
      for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
      try { await voiceCoordinator?.dispose() } catch (error) { errors.push(error) }
      if (errors.length > 0) throw new AggregateError(errors, 'Pet bridge cleanup failed')
    }
  })

  return {
    selectPet,
    retryCollection: () => { retryCollectionFn() },
  }
}
