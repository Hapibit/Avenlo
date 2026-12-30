/** In-page floating 2D companion carrier when running in a browser without native Electron IPC. */
import type {
  PetAppearanceDecision,
  PetDesktopApi,
  PetDesktopAppearance,
  PetDesktopCommand,
  PetDesktopEvent,
  PetFeedingTreat,
} from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PlaybackIdentity } from '@deepseek-ai/dsh-avenlo-pet/types'
import {
  chooseChatAffectAction,
  chooseSleep,
  selectFeedingActionsForTreat,
  selectPreferredFeedingActions,
} from './schedule.ts'
import { randomUUID } from './uuid.ts'
import {
  applyVideoFacing,
  clearActiveCommand,
  clearClipWatchdog,
  clearIdleLoop,
  clearImpactTimers,
  clearSavedDraggedPosition,
  clearTerminalWorkState,
  clearVideoSource,
  COAX_FEED_LINES,
  createAssetBlobCache,
  DEFAULT_PET_KEY,
  getStageCenter,
  pickCopy,
  playBaseLoop,
  playClip,
  readSavedDraggedPosition,
  resetStageGaze,
  resolveWorkClipName,
  SULKING_AUTO_COOLDOWN_MS,
  syncSpeakingVisual,
  updateSlotHome,
  type PetSlot,
  type PetSlotState,
  type WebPetAffectPhase,
} from './web-pet-carrier-assets.ts'
import {
  activateCarrierAppearance,
  applyCarrierSlotNotice,
  discardCarrierAppearance,
  prepareCarrierAppearance,
  previewCarrierAppearance,
} from './web-pet-carrier-appearance.ts'
import { createPetBubbleController } from './web-pet-carrier-bubble.ts'
import { bindSlotStageInteractions } from './web-pet-carrier-interactions.ts'
import {
  clampWebSize,
  computeAnchorBounds,
  createWebPetLayoutController,
  DEFAULT_HOME,
} from './web-pet-carrier-layout.ts'
import {
  createWebPetMotionController,
  stopActiveMotion,
} from './web-pet-carrier-motion.ts'
import { createPetPanelController } from './web-pet-carrier-panel.ts'
import { attachNarrowCollapseControls, detectDocumentColorScheme, type NarrowCollapseHandle } from './web-pet-carrier-narrow.ts'
import { ensureStyles } from './web-pet-carrier-styles.ts'
import {
  bindCarrierThemeWatcher,
  bindCarrierWindowBridge,
  mergeCompanionStateCommand,
  pickRandomStationaryAction,
} from './web-pet-drag-guard.ts'
import { DEFAULT_WEB_PHYSICS } from './web-pet-physics.ts'
import {
  createWebPetReactionHelper,
  hasMultiTreatCatalog,
  WEB_FEED_TREAT_LINES,
  WEB_SLEEP_START_LINE,
  WEB_WAKE_LINE,
} from './web-pet-reactions.ts'
import { createWebPetStageFx } from './web-pet-stage-fx.ts'
import { createWebPetVoicePackPlayer } from './web-pet-voice-pack.ts'

/** The supported controls and lifecycle of a Web pet renderer. */
export interface BrowserPetCarrier extends PetDesktopApi {
  dispose(): void
}

/** Optional theme bridge for syncing the floating carrier's dark SVG filter attribute. */
export interface BrowserPetCarrierOptions {
  readonly getColorScheme?: () => 'light' | 'dark' | undefined
  readonly subscribeTheme?: (listener: (scheme: 'light' | 'dark') => void) => () => void
}

/**
 * Create an in-page Web `PetDesktopApi` when running in a real browser without Electron preload.
 * Returns `undefined` in Node or jsdom unit test environments so headless tests stay untouched.
 * @param options Optional theme subscription bridge from `ctx.theme`.
 * @returns The mounted Web renderer, or `undefined` when no carrier can be created.
 */
export function createBrowserPetCarrier(options?: BrowserPetCarrierOptions): BrowserPetCarrier | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return undefined

  let disposed = false
  let ownerClaimMode = false
  let ownerToken: string | null = null
  let panicHidden = false
  let currentColorScheme: 'light' | 'dark' = options?.getColorScheme?.() ?? detectDocumentColorScheme()
  const listeners = new Set<(event: PetDesktopEvent) => void>()
  const slots = new Map<string, PetSlot>()
  const narrowHandles = new Map<string, NarrowCollapseHandle>()
  const pendingLayoutSync = new Map<string, number | undefined>()
  const copy = pickCopy()

  const applyColorScheme = (scheme: 'light' | 'dark'): void => {
    if (currentColorScheme === scheme) return
    currentColorScheme = scheme
    for (const slot of slots.values()) {
      slot.root.dataset.petTheme = scheme
    }
  }
  const disposeThemeWatcher = bindCarrierThemeWatcher({
    isDisposed: () => disposed,
    getScheme: () => options?.getColorScheme?.() ?? detectDocumentColorScheme(),
    subscribeTheme: options?.subscribeTheme,
    onSchemeChange: applyColorScheme,
  })

  const isAuthorized = (providedToken: unknown): boolean => {
    if (ownerClaimMode) {
      return ownerToken !== null && typeof providedToken === 'string' && providedToken === ownerToken
    }
    return providedToken === undefined
  }

  const unauthorized = (): Promise<never> => Promise.reject(new Error('pet stale owner claim'))
  const staleGeneration = (): Promise<never> => Promise.reject(new Error('pet stale generation'))

  const emit = (event: PetDesktopEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        console.debug('[ui-avenlo-pet] isolated carrier listener failed:', error)
      }
    }
  }

  const emitWithOwner = (slot: PetSlotState, event: PetDesktopEvent): void => {
    emit({
      ...event,
      petId: slot.petId,
      ...(ownerToken === null ? {} : { ownerToken }),
    })
  }

  const emitReceipt = (
    petId: string,
    generation: number,
    identity: PlaybackIdentity,
    status: 'playing' | 'ended' | 'failed' | 'cancelled',
    tokenField: string | undefined,
    reason?: string,
  ): void => {
    emit({
      type: 'receipt',
      generation,
      report: {
        ...identity,
        status,
        ...(reason === undefined ? {} : { reason }),
      },
      petId,
      ...(tokenField === undefined ? {} : { ownerToken: tokenField }),
    })
  }

  const cancelActiveHostCommand = (slot: PetSlotState): void => {
    clearTerminalWorkState(slot)
    clearClipWatchdog(slot)
    if (slot.activeCommandIdentity !== undefined) {
      const identity = slot.activeCommandIdentity
      const generation = slot.activeCommandGeneration ?? slot.generation
      clearActiveCommand(slot)
      slot.video.onended = null
      slot.video.onerror = null
      emitReceipt(slot.petId, generation, identity, 'cancelled', ownerToken ?? undefined)
    } else if (slot.activeCommandId !== undefined) {
      clearActiveCommand(slot)
    }
  }

  const syncSlotLayoutOrDefer = (slot: PetSlot, size?: number): void => {
    if (!slot.dragging && slot.motionKind === 'idle') {
      pendingLayoutSync.delete(slot.petId)
      layout.syncSlotLayout(slot, size)
      return
    }
    pendingLayoutSync.set(slot.petId, size)
  }

  const flushPendingLayoutSync = (slotState: PetSlotState): void => {
    if (disposed || slotState.dragging || slotState.motionKind !== 'idle') return
    const fullSlot = slots.get(slotState.petId)
    if (fullSlot === undefined) return
    if (pendingLayoutSync.has(slotState.petId)) {
      const deferredSize = pendingLayoutSync.get(slotState.petId)
      pendingLayoutSync.delete(slotState.petId)
      narrowHandles.get(fullSlot.petId)?.sync()
      layout.syncSlotLayout(fullSlot, deferredSize)
    }
    if (fullSlot.bubbleCtrl.element.dataset.visible === 'true') fullSlot.bubbleCtrl.syncPlacement()
  }

  const layout = createWebPetLayoutController(
    () => disposed,
    () => {
      if (disposed) return
      for (const slot of slots.values()) {
        syncSlotLayoutOrDefer(slot)
        if (slot.bubbleCtrl.element.dataset.visible === 'true') slot.bubbleCtrl.syncPlacement()
      }
    },
  )

  const motion = createWebPetMotionController({
    layout,
    isDisposed: () => disposed,
    isPanicHidden: () => panicHidden,
    hasSlots: () => slots.size > 0,
    getSlot: petId => slots.get(petId),
    getAllSlots: () => slots.values(),
    cancelActiveHostCommand,
    onMotionIdle: flushPendingLayoutSync,
  })

  const setAffectPhase = (slot: PetSlotState, phase: WebPetAffectPhase): void => {
    slot.affectPhase = phase
    if (slot.sulkingCooldownTimer !== undefined) {
      clearTimeout(slot.sulkingCooldownTimer)
      slot.sulkingCooldownTimer = undefined
    }
    if (phase === 'normal') {
      delete slot.root.dataset.affectPhase
    } else {
      slot.root.dataset.affectPhase = phase
    }
    slot.sulkingReversed = phase === 'sulking'
    applyVideoFacing(slot)
    if (phase === 'sulking' || phase === 'tail-slap') {
      resetStageGaze(slot)
    }
    if (phase === 'sulking') {
      slot.sulkingCooldownTimer = setTimeout(() => {
        slot.sulkingCooldownTimer = undefined
        if (disposed || slot.affectPhase !== 'sulking' || slot.sleeping) return
        setAffectPhase(slot, 'normal')
        const fullSlot = slots.get(slot.petId)
        if (fullSlot !== undefined) {
          fullSlot.stageFx.soothe()
          fullSlot.bubbleCtrl.showIfUnlocked('算啦算啦，本鱼大人有大量，不跟你计较啦~', 4000, 'petting')
          playBaseLoop(fullSlot)
          motion.armIdleLoop(fullSlot)
        }
      }, SULKING_AUTO_COOLDOWN_MS)
    }
  }

  const setSlotPanicHidden = (slot: PetSlot, hidden: boolean): void => {
    if (hidden) {
      slot.root.dataset.panicHidden = 'true'
      stopActiveMotion(slot)
      clearIdleLoop(slot)
      clearImpactTimers(slot)
      resetStageGaze(slot)
      slot.stageFx.clearNow()
      slot.bubbleCtrl.hide()
    } else {
      delete slot.root.dataset.panicHidden
      motion.armIdleLoop(slot)
    }
  }

  const disposeWindowBridge = bindCarrierWindowBridge({
    isDisposed: () => disposed,
    defaultPetKey: DEFAULT_PET_KEY,
    onPanicHide: (hidden) => {
      panicHidden = hidden
      for (const slot of slots.values()) setSlotPanicHidden(slot, panicHidden)
    },
    onSpeechPhase: ({ petId, generation, phase, text, canReplay }) => {
      const slot = slots.get(petId)
      if (slot === undefined) return
      if (generation !== undefined && generation !== slot.generation) return
      slot.bubbleCtrl.setSpeechPhase(phase, text, canReplay)
    },
    onResize: () => {
      layout.syncRightbarObservers()
      if (disposed) return
      for (const slot of slots.values()) {
        if (!slot.dragging && slot.motionKind === 'idle') {
          narrowHandles.get(slot.petId)?.sync()
          syncSlotLayoutOrDefer(slot)
        } else {
          pendingLayoutSync.set(slot.petId, undefined)
        }
        if (slot.bubbleCtrl.element.dataset.visible === 'true') slot.bubbleCtrl.syncPlacement()
      }
    },
  })

  const retireAllSlots = (): void => {
    pendingLayoutSync.clear()
    for (const slot of slots.values()) {
      stopActiveMotion(slot)
      clearIdleLoop(slot); clearImpactTimers(slot); resetStageGaze(slot)
      slot.stageFx.dispose(); slot.voicePack.dispose(); slot.panelCtrl.hide(); slot.panelCtrl.clearChatInputs(); slot.bubbleCtrl.dispose()
      narrowHandles.get(slot.petId)?.dispose(); narrowHandles.delete(slot.petId)
      slot.preparing?.controller.abort(); delete slot.preparing
      clearVideoSource(slot); slot.assetCache.revokeAll(); slot.root.remove()
    }
    slots.clear()
  }

  const toggleSleep = (slot: PetSlot): void => {
    if (!slot.visible || slot.active === undefined) return
    const goingToSleep = !slot.sleeping
    if (goingToSleep && (slot.speaking || slot.callSpeaking || slot.panelCtrl.isCallOpen())) return
    const actions = slot.active.catalog.actions
    const startClip = chooseSleep(actions, 'start', Math.random)?.name
    const loopClip = chooseSleep(actions, 'loop', Math.random)?.name
    const endClip = chooseSleep(actions, 'end', Math.random)?.name
    const targetSleepClip = startClip ?? loopClip
    if (goingToSleep && targetSleepClip === undefined) return
    const wasFullSleeping = slot.sleepPhase === 'sleeping'
    const targetWakeClip = wasFullSleeping && endClip !== undefined ? endClip : slot.active.idleName
    if (!goingToSleep && targetWakeClip === undefined) return

    cancelActiveHostCommand(slot)
    stopActiveMotion(slot)
    clearIdleLoop(slot)

    const interactionStartedAt = Date.now()
    const mark = Symbol('web pet sleep')
    slot.sleepStarting = mark

    if (goingToSleep) {
      const useStartPhase = startClip !== undefined && loopClip !== undefined
      const commitSleeping = (phase: 'starting' | 'sleeping'): void => {
        slot.sleeping = true
        slot.softSleeping = false
        slot.sleepPhase = phase
        clearIdleLoop(slot)
        clearImpactTimers(slot)
        resetStageGaze(slot)
        if (slot.affectPhase !== 'normal') setAffectPhase(slot, 'normal')
        slot.stageFx.soothe()
        const center = getStageCenter(slot)
        slot.stageFx.spawnEmote(center.x + center.width * 0.2, center.y - center.height * 0.26, 'zzz')
        slot.bubbleCtrl.showIfUnlocked(WEB_SLEEP_START_LINE, 3000, 'sleep')
        slot.panelCtrl.updateSleepButton()
        emitWithOwner(slot, {
          type: 'sleep-state', generation: slot.generation, sleeping: true,
          interactionId: ++slot.interactionId, interactionStartedAt,
        })
      }
      playClip(
        slot,
        targetSleepClip,
        !useStartPhase,
        useStartPhase
          ? () => {
            if (disposed || !slot.sleeping || slot.sleepPhase !== 'starting') return
            slot.sleepPhase = 'sleeping'
            playClip(slot, loopClip, true)
          }
          : undefined,
        (ok) => {
          if (slot.sleepStarting !== mark || disposed) return
          slot.sleepStarting = undefined
          if (!ok) {
            if (useStartPhase) {
              playClip(slot, loopClip, true, undefined, (loopOk) => {
                if (disposed) return
                if (!loopOk) { slot.bubbleCtrl.show(copy.webSleepFailed); playBaseLoop(slot); motion.armIdleLoop(slot); return }
                commitSleeping('sleeping')
              })
              return
            }
            slot.bubbleCtrl.show(copy.webSleepFailed)
            playBaseLoop(slot)
            motion.armIdleLoop(slot)
            return
          }
          commitSleeping(useStartPhase ? 'starting' : 'sleeping')
        },
      )
      return
    }

    const useWakePhase = wasFullSleeping && endClip !== undefined
    playClip(
      slot,
      targetWakeClip,
      !useWakePhase,
      useWakePhase
        ? () => {
          if (disposed || slot.sleeping || slot.sleepPhase !== 'waking') return
          slot.sleepPhase = 'awake'
          playBaseLoop(slot)
          motion.armIdleLoop(slot)
        }
        : undefined,
      (ok) => {
        if (slot.sleepStarting !== mark || disposed) return
        slot.sleepStarting = undefined
        if (!ok) {
          slot.sleeping = false
          slot.softSleeping = false
          slot.sleepPhase = 'awake'
          slot.panelCtrl.updateSleepButton()
          playBaseLoop(slot)
          motion.armIdleLoop(slot)
          return
        }
        slot.sleeping = false
        slot.softSleeping = false
        slot.sleepPhase = useWakePhase ? 'waking' : 'awake'
        slot.bubbleCtrl.showIfUnlocked(WEB_WAKE_LINE, 3000, 'wake')
        slot.panelCtrl.updateSleepButton()
        emitWithOwner(slot, {
          type: 'sleep-state', generation: slot.generation, sleeping: false,
          interactionId: ++slot.interactionId, interactionStartedAt,
        })
        if (!useWakePhase) motion.armIdleLoop(slot)
      },
    )
  }

  const feedTreat = (slot: PetSlot, treat: PetFeedingTreat): void => {
    if (!slot.visible || slot.sleeping || slot.active === undefined) return
    const actions = slot.active.catalog.actions
    const wasUpset = slot.affectPhase !== 'normal'
    const center = getStageCenter(slot)
    const dockRect = slot.panelCtrl.dock.getBoundingClientRect()
    const fromX = dockRect.width > 0 ? dockRect.left + dockRect.width * 0.5 : center.x
    const fromY = dockRect.height > 0 ? dockRect.top + dockRect.height * 0.5 : center.y + center.height * 0.52
    const applyCoaxOrSparkle = (): void => {
      slot.stageFx.spawnTreatArc(fromX, fromY, center.x, center.y - center.height * 0.08, treat)
      if (wasUpset) {
        clearImpactTimers(slot)
        setAffectPhase(slot, 'normal')
        slot.awakeClickTimes.length = 0
        slot.stageFx.soothe()
        slot.stageFx.burstHearts(center.x, center.y - center.height * 0.2, 5)
      } else {
        slot.stageFx.burstSparkles(center.x, center.y - center.height * 0.16, 3)
      }
    }
    if (!hasMultiTreatCatalog(actions)) {
      if (slot.activeCommandId !== undefined) return
      const feeding = selectPreferredFeedingActions(actions)[0]
      if (feeding === undefined) return
      applyCoaxOrSparkle()
      if (wasUpset) slot.bubbleCtrl.showIfUnlocked(COAX_FEED_LINES[treat], 4500, 'feeding')
      emitWithOwner(slot, { type: 'action-request', generation: slot.generation, name: feeding.name })
      return
    }
    const chosen = selectFeedingActionsForTreat(actions, treat)
      .find(action => slot.active?.assets.has(action.name) === true)
    if (chosen === undefined) return
    cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    slot.awakeClickTimes.length = 0
    applyCoaxOrSparkle()
    slot.bubbleCtrl.showIfUnlocked(wasUpset ? COAX_FEED_LINES[treat] : WEB_FEED_TREAT_LINES[treat], 4500, 'feeding')
    const followUp = slot.reactions.pickFeedFollowUpClip(actions, treat, slot.facing)
    playClip(slot, chosen.name, false, () => {
      if (disposed || slot.sleeping) return
      if (followUp !== undefined && slot.active?.assets.has(followUp.name) === true) {
        playClip(slot, followUp.name, false, () => {
          if (disposed || slot.sleeping) return
          playBaseLoop(slot)
          motion.armIdleLoop(slot)
        })
        return
      }
      playBaseLoop(slot)
      motion.armIdleLoop(slot)
    })
    emitWithOwner(slot, { type: 'feeding', generation: slot.generation, treat })
  }

  const playNamedAction = (slot: PetSlot, actionName: string): boolean => {
    if (!slot.visible || slot.sleeping || slot.active === undefined) return false
    const match = slot.active.catalog.actions.find(action => action.name === actionName)
    if (match === undefined || !slot.active.assets.has(match.name)) return false
    cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    if (match.role === 'idle') {
      playBaseLoop(slot)
      motion.armIdleLoop(slot)
      return true
    }
    slot.recentActionNames.push(match.name)
    if (slot.recentActionNames.length > 6) slot.recentActionNames.shift()
    slot.bubbleCtrl.showIfUnlocked(slot.reactions.describeActionLine(match.name), 3000, 'action')
    playClip(slot, match.name, false, () => { playBaseLoop(slot); motion.armIdleLoop(slot) })
    return true
  }

  const playRandomAction = (slot: PetSlot): string | undefined => {
    if (!slot.visible || slot.sleeping || slot.active === undefined) return undefined
    const active = slot.active
    const picked = pickRandomStationaryAction({
      actions: active.catalog.actions,
      actionNames: active.actionNames,
      hasAsset: name => active.assets.has(name),
      facing: slot.facing,
      recentActionNames: slot.recentActionNames,
    })
    if (picked === undefined) return undefined
    if (picked.trackRecent) {
      slot.recentActionNames.push(picked.name)
      if (slot.recentActionNames.length > 6) slot.recentActionNames.shift()
    }
    cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    slot.bubbleCtrl.showIfUnlocked(slot.reactions.describeActionLine(picked.name), 3000, 'action')
    playClip(slot, picked.name, false, () => { playBaseLoop(slot); motion.armIdleLoop(slot) })
    return picked.name
  }

  const resolveExistingSlot = (
    petIdInput: string | undefined,
    generation: number,
  ): { petId: string; slot: PetSlot } | Promise<never> | null => {
    const petId = petIdInput ?? DEFAULT_PET_KEY
    const slot = slots.get(petId)
    if (!slot) return null
    if (generation !== slot.generation) return staleGeneration()
    return { petId, slot }
  }

  const resetSlotLifecycleState = (slot: PetSlot): void => {
    slot.previewAbort?.abort(); delete slot.previewAbort
    slot.preparing?.controller.abort(); delete slot.preparing
    stopActiveMotion(slot)
    clearImpactTimers(slot)
    resetStageGaze(slot)
    slot.stageFx.clearNow()
    setAffectPhase(slot, 'normal')
    slot.voicePack.stop()
    slot.reactions.reset()
    clearVideoSource(slot); slot.bubbleCtrl.hide(); clearActiveCommand(slot)
    slot.prepared = undefined; slot.workState = 'idle'; slot.workTask = null
    slot.sleeping = false; slot.softSleeping = false; slot.sleepPhase = 'awake'
    slot.dragging = false
    slot.awakeClickTimes.length = 0
    slot.tickleClickTimes.length = 0
    slot.recentClickNames.length = 0
    slot.recentActionNames.length = 0
    syncSpeakingVisual(slot); slot.sleepStarting = undefined
    slot.panelCtrl.resetCallBar(); slot.panelCtrl.updateSleepButton()
  }

  const ensureSlot = (petId: string, generation: number): PetSlot => {
    const existing = slots.get(petId)
    if (existing !== undefined) {
      existing.generation = generation
      return existing
    }
    ensureStyles()
    const root = document.createElement('div')
    root.className = 'avenlo-web-pet-root'
    root.dataset.avenloWebPet = petId
    root.dataset.petTheme = currentColorScheme
    root.dataset.dockOpen = 'false'
    root.setAttribute('role', 'region')
    root.setAttribute('aria-label', copy.webStageLabel)

    const stage = document.createElement('div')
    stage.className = 'avenlo-web-pet-stage'
    const holdCanvas = document.createElement('canvas')
    holdCanvas.className = 'avenlo-web-pet-hold'
    holdCanvas.setAttribute('aria-hidden', 'true')
    const video = document.createElement('video')
    video.className = 'avenlo-web-pet-video'
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    video.loop = true
    video.addEventListener('loadedmetadata', () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const aspect = video.videoHeight / video.videoWidth
        if (aspect > 0.25 && aspect < 0.85) {
          root.style.setProperty('--avenlo-pet-aspect', aspect.toFixed(4))
          root.dataset.landscapeStage = 'true'
        } else {
          root.style.removeProperty('--avenlo-pet-aspect')
          delete root.dataset.landscapeStage
        }
      }
    })
    let holdReleaseSeq = 0
    const releaseHold = (): void => {
      if (holdCanvas.dataset.holding !== 'true' || video.readyState < 2) return
      const seq = ++holdReleaseSeq
      const expectedSrc = video.src
      const commit = (): void => {
        if (disposed || seq !== holdReleaseSeq || video.src !== expectedSrc || video.readyState < 2) return
        if (holdCanvas.dataset.holding === 'true') {
          delete holdCanvas.dataset.holding
        }
      }
      const videoWithRvfc = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (callback: () => void) => number
      }
      if (typeof videoWithRvfc.requestVideoFrameCallback === 'function') {
        videoWithRvfc.requestVideoFrameCallback(commit)
      } else if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(commit)
      } else {
        commit()
      }
    }
    video.addEventListener('loadeddata', releaseHold)
    const hitbox = document.createElement('div')
    hitbox.className = 'avenlo-web-pet-hitbox'
    hitbox.tabIndex = 0
    hitbox.setAttribute('role', 'button')
    hitbox.setAttribute('aria-label', copy.webStageLabel)
    stage.append(holdCanvas, video, hitbox)

    const size = clampWebSize(220)
    const initialHome = { ...DEFAULT_HOME }
    const initialBounds = computeAnchorBounds(
      size,
      initialHome,
      layout.getRightbarAvoidanceWidth(),
      layout.getLeftSidebarAvoidanceWidth(),
    )

    const state: PetSlotState = {
      petId,
      generation,
      visible: true,
      speaking: false,
      speakingLevel: 0,
      callSpeaking: false,
      callSpeakingLevel: 0,
      sleeping: false,
      softSleeping: false,
      sleepPhase: 'awake',
      clickSound: true,
      interactionId: 0,
      sleepStarting: undefined,
      fixed: false,
      userDragged: false,
      dragging: false,
      motionKind: 'idle',
      motionRafId: undefined,
      flightVelocity: null,
      squashAnimation: undefined, tiltAnimation: undefined, squashTimer: undefined,
      lastPressAt: 0,
      lastDizzyBounceAt: Number.NEGATIVE_INFINITY,
      physics: { ...DEFAULT_WEB_PHYSICS },
      requestedWidth: 220,
      home: initialHome,
      lastHomeKey: undefined,
      workState: 'idle',
      workTask: null,
      root, stage, video, holdCanvas,
      idleTimer: undefined, impactTimer: undefined, shakeTimer: undefined, sulkingCooldownTimer: undefined,
      affectPhase: 'normal', lastTailSlapAt: Number.NEGATIVE_INFINITY, sulkingReversed: false, facing: 'left',
      frequency: { idle: 68, turn: 5, move: 5, action: 22 }, companionState: undefined,
      gestureId: 0, lastPettingAt: Number.NEGATIVE_INFINITY, pettingCursor: 0,
      awakeClickTimes: [], tickleClickTimes: [], recentClickNames: [], recentActionNames: [],
      currentObjectUrl: undefined, currentClipName: undefined, playGeneration: 0,
      clipWatchdogTimer: undefined, clipWatchdogCleanup: undefined, onClipRecover: undefined, cancelActiveDrag: undefined,
      videoPlayPending: false, lastPlayErrorAt: 0,
      activeCommandId: undefined, activeCommandIdentity: undefined, activeCommandGeneration: undefined,
      assetCache: createAssetBlobCache(), prepared: undefined, active: undefined, bounds: initialBounds,
    }

    const canPlayLocalSfx = (): boolean => (
      !disposed
      && state.visible
      && state.clickSound
      && !state.speaking
      && !state.callSpeaking
      && !panelCtrl.isCallOpen()
      && state.companionState?.silent !== true
      && state.companionState?.fullscreenSuppressed !== true
      && state.companionState?.voiceCallActive !== true
      && !panicHidden
      && state.root.dataset.panicHidden !== 'true'
    )
    const reactions = createWebPetReactionHelper()
    const voicePack = createWebPetVoicePackPlayer({
      canPlay: canPlayLocalSfx,
    })

    const bubbleCtrl = createPetBubbleController({
      petId,
      copy,
      slotState: state,
      isDisposed: () => disposed,
      hasSlot: () => slots.has(petId),
      isPanicHidden: () => panicHidden,
      emit,
      emitWithOwner: (event) => { emitWithOwner(state, event) },
      openChatBar: (draft) => { panelCtrl.openChatBar(draft) },
      openDock: () => { panelCtrl.openDock() },
      scheduleCloseDock: (delayMs) => { panelCtrl.scheduleCloseDock(delayMs) },
      playClipAndReturnToBase: (clipName) => {
        playClip(state, clipName, false, () => {
          playBaseLoop(state)
          // 反应片段结束后必须恢复自主待机调度，否则一次气泡/碎碎念打断就会永久丢失 idle 定时链。
          motion.armIdleLoop(state)
        })
      },
      getLeftSidebarWidth: () => layout.getLeftSidebarAvoidanceWidth(),
      getRightbarWidth: () => layout.getRightbarAvoidanceWidth(),
      isSplitPaneActive: () => layout.isSplitPaneActive(),
      onStopSpeech: () => {
        emitWithOwner(state, { type: 'bubble-action', generation: state.generation, actionId: 'stop-speech' })
      },
      onReplaySpeech: () => {
        emitWithOwner(state, { type: 'bubble-action', generation: state.generation, actionId: 'replay-speech' })
      },
    })

    const panelCtrl = createPetPanelController({
      copy,
      root,
      slotState: state,
      emitWithOwner: (event) => { emitWithOwner(state, event) },
      toggleSleep: () => { toggleSleep(slot) },
      feedTreat: (treat) => { feedTreat(slot, treat) },
      playRandomAction: () => playRandomAction(slot),
      playNamedAction: actionName => playNamedAction(slot, actionName),
      resetPosition: () => {
        pendingLayoutSync.delete(state.petId)
        stopActiveMotion(slot, true)
        state.userDragged = false
        clearSavedDraggedPosition(state.petId)
        layout.applyAnchorPosition(state)
      },
      toggleClickSound: () => {
        state.clickSound = !state.clickSound
        if (!state.clickSound) voicePack.stop()
        bubbleCtrl.showIfUnlocked(state.clickSound ? copy.webMenuClickSoundOn : copy.webMenuClickSoundOff, 2400, 'default')
      },
      onDockOpen: () => { layout.syncDockPlacement(state) },
      onStartCall: () => { voicePack.stop() },
      showBubble: (text, durationMs, kind) => { bubbleCtrl.show(text, durationMs, kind) },
    })

    const stageFx = createWebPetStageFx()
    const slot: PetSlot = Object.assign(state, { bubbleCtrl, panelCtrl, voicePack, reactions, stageFx })
    let recoveringClip = false
    slot.onClipRecover = () => {
      if (disposed || !slot.visible || recoveringClip) return
      recoveringClip = true
      try {
        const idleName = slot.active?.idleName
        if (idleName !== undefined && slot.active?.assets.has(idleName) === true) {
          playClip(slot, idleName, true)
        }
        motion.armIdleLoop(slot)
      } finally {
        recoveringClip = false
      }
    }
    panelCtrl.dock.addEventListener('pointerdown', () => {
      if (state.clickSound) {
        voicePack.unlock()
        stageFx.unlockAudio()
      }
    })

    const interactions = bindSlotStageInteractions({
      slot,
      hitbox,
      copy,
      layout,
      motion,
      isDisposed: () => disposed,
      canPlayLocalSfx,
      cancelActiveHostCommand,
      setAffectPhase,
      toggleSleep,
      emitWithOwner,
    })
    const baseStageFx = slot.stageFx
    slot.stageFx = {
      ...baseStageFx,
      dispose() {
        interactions.dispose()
        baseStageFx.dispose()
      },
    }

    panelCtrl.bindSurfaceEvents([stage, hitbox], stage)

    root.append(bubbleCtrl.element, stage, panelCtrl.dock, panelCtrl.callBar, panelCtrl.chatBar, panelCtrl.menu, panelCtrl.actionPicker)
    narrowHandles.set(petId, attachNarrowCollapseControls(root, copy, () => {
      syncSlotLayoutOrDefer(slot)
      if (bubbleCtrl.element.dataset.visible === 'true') bubbleCtrl.syncPlacement()
    }))
    if (panicHidden) root.dataset.panicHidden = 'true'
    const savedPos = readSavedDraggedPosition(petId)
    if (savedPos !== undefined) {
      state.userDragged = true
      layout.applyDraggedPosition(state, savedPos.x, savedPos.y, size)
    } else {
      layout.applyAnchorPosition(state, size)
    }
    document.body.appendChild(root)
    slots.set(petId, slot)
    return slot
  }

  const applyCommand = (slot: PetSlot, petId: string, cmd: PetDesktopCommand, tokenField: string | undefined): void => {
    switch (cmd.kind) {
      case 'soft-sleep': {
        slot.sleeping = cmd.sleeping
        slot.softSleeping = cmd.sleeping
        slot.sleepPhase = cmd.sleeping ? 'sleeping' : 'awake'
        if (cmd.sleeping) {
          clearIdleLoop(slot)
          clearImpactTimers(slot)
          resetStageGaze(slot)
          slot.stageFx.soothe()
          slot.bubbleCtrl.hide()
        } else {
          motion.armIdleLoop(slot)
        }
        slot.panelCtrl.updateSleepButton()
        if (!slot.activeCommandId) playBaseLoop(slot)
        return
      }
      case 'panic-hide':
        panicHidden = cmd.hidden
        for (const activeSlot of slots.values()) setSlotPanicHidden(activeSlot, cmd.hidden)
        return
      case 'companion-state': {
        const next = mergeCompanionStateCommand(slot.companionState, cmd)
        slot.companionState = next
        if (next.voiceCallActive === true) slot.voicePack.stop()
        motion.armIdleLoop(slot)
        return
      }
      case 'speaking': {
        slot.speaking = cmd.speaking
        if (cmd.speaking) clearIdleLoop(slot)
        const level = cmd.level ?? 0
        slot.speakingLevel = cmd.speaking && Number.isFinite(level) && level > 0 ? Math.min(1, level) : 0
        syncSpeakingVisual(slot)
        const caption = cmd.caption
        if (cmd.speaking && caption?.text !== undefined) slot.bubbleCtrl.showSpeechCaption(caption.text, caption.id)
        else if (caption !== undefined) slot.bubbleCtrl.hideSpeechCaption(caption.id)
        if (!slot.activeCommandId) {
          const playingAction = slot.currentClipName !== undefined
            && slot.currentClipName !== slot.active?.idleName
            && slot.currentClipName !== slot.active?.speakingName
          if (!playingAction) playBaseLoop(slot)
        }
        if (!cmd.speaking) motion.armIdleLoop(slot)
        return
      }
      case 'behavior':
        slot.fixed = cmd.fixed
        slot.frequency = { ...cmd.frequency }
        slot.physics = { ...cmd.physics }
        slot.clickSound = cmd.switches.clickSound
        if (!slot.clickSound) slot.voicePack.stop()
        if (slot.fixed) {
          slot.cancelActiveDrag?.()
          if (slot.motionKind !== 'idle') stopActiveMotion(slot, true)
        }
        if (cmd.home) {
          updateSlotHome(slot, cmd.home)
          syncSlotLayoutOrDefer(slot)
        }
        motion.armIdleLoop(slot)
        return
      case 'work': {
        slot.workState = cmd.state
        const taskText = cmd.task?.trim() ? cmd.task.trim() : null
        slot.workTask = cmd.state === 'idle' ? null : taskText
        slot.root.dataset.workState = cmd.state
        if (cmd.state === 'idle') {
          slot.bubbleCtrl.hideIfKind('work')
          if (!slot.activeCommandId) playBaseLoop(slot)
          motion.armIdleLoop(slot)
          return
        }
        clearIdleLoop(slot)
        slot.bubbleCtrl.showWork(cmd.state, taskText)
        const terminal = cmd.state === 'success' || cmd.state === 'error'
        const resetTerminalWorkToIdle = (): void => {
          slot.workState = 'idle'
          slot.workTask = null
          slot.root.dataset.workState = 'idle'
          if (!slot.activeCommandId) playBaseLoop(slot)
          motion.armIdleLoop(slot)
        }
        if (slot.active !== undefined && !slot.activeCommandId && !slot.speaking && !slot.callSpeaking) {
          const workClip = resolveWorkClipName(slot.active, cmd.state)
          if (workClip !== undefined) {
            const activeWorkState = cmd.state
            const finishWorkClip = (): void => {
              if (slot.workState === activeWorkState && !slot.activeCommandId) {
                resetTerminalWorkToIdle()
              }
            }
            playClip(
              slot,
              workClip,
              !terminal,
              terminal ? finishWorkClip : undefined,
              undefined,
              terminal ? () => { finishWorkClip() } : undefined,
            )
            return
          }
        }
        if (terminal) {
          resetTerminalWorkToIdle()
        }
        return
      }
      case 'stop': {
        clearTerminalWorkState(slot)
        clearClipWatchdog(slot)
        if (slot.activeCommandIdentity !== undefined && (!cmd.commandId || slot.activeCommandId === cmd.commandId)) {
          const identity = slot.activeCommandIdentity
          const generation = slot.activeCommandGeneration ?? cmd.generation
          clearActiveCommand(slot)
          slot.video.onended = null
          slot.video.onerror = null
          emitReceipt(petId, generation, identity, 'cancelled', tokenField)
        } else if (!cmd.commandId || slot.activeCommandId === cmd.commandId) {
          clearActiveCommand(slot)
        }
        playBaseLoop(slot)
        motion.armIdleLoop(slot)
        return
      }
      case 'chat-affect': {
        if (
          !slot.visible
          || panicHidden
          || slot.root.dataset.panicHidden === 'true'
          || slot.sleeping
          || slot.active === undefined
          || slot.activeCommandId !== undefined
          || slot.speaking
          || slot.callSpeaking
          || slot.workState !== 'idle'
        ) {
          return
        }
        const affectClip = chooseChatAffectAction(
          slot.active.catalog.actions,
          cmd.mood,
          cmd.intensity,
          slot.currentClipName,
          Math.random,
          slot.facing,
        )
        if (affectClip !== undefined && slot.active.assets.has(affectClip.name)) {
          clearIdleLoop(slot)
          playClip(slot, affectClip.name, false, () => { playBaseLoop(slot); motion.armIdleLoop(slot) })
        }
        return
      }
      case 'walk-to': {
        motion.startWalkTo(slot, {
          x: cmd.x,
          y: cmd.y,
          ...(cmd.clip === undefined ? {} : { clip: cmd.clip }),
          ...(cmd.returnAfterMs === undefined ? {} : { returnAfterMs: cmd.returnAfterMs }),
        })
        return
      }
      case 'edge-peek':
      case 'window-supervisor':
        return
      case 'play': {
        clearTerminalWorkState(slot)
        if (slot.activeCommandIdentity !== undefined && slot.activeCommandId !== cmd.identity.commandId) {
          emitReceipt(petId, slot.activeCommandGeneration ?? cmd.generation, slot.activeCommandIdentity, 'cancelled', tokenField)
        }
        clearIdleLoop(slot)
        slot.activeCommandId = cmd.identity.commandId
        slot.activeCommandIdentity = { ...cmd.identity }
        slot.activeCommandGeneration = cmd.generation
        if (!slot.active?.assets.has(cmd.name)) {
          clearActiveCommand(slot)
          emitReceipt(petId, cmd.generation, cmd.identity, 'failed', tokenField, 'Action clip unavailable')
          motion.armIdleLoop(slot)
          return
        }
        const finishCommand = (status: 'ended' | 'failed', reason?: string): void => {
          if (slot.activeCommandId !== cmd.identity.commandId) return
          clearActiveCommand(slot)
          emitReceipt(petId, cmd.generation, cmd.identity, status, tokenField, reason)
          playBaseLoop(slot)
          motion.armIdleLoop(slot)
        }
        playClip(
          slot, cmd.name, false,
          () => { finishCommand('ended') },
          (ok) => {
            if (ok && slot.activeCommandId === cmd.identity.commandId) emitReceipt(petId, cmd.generation, cmd.identity, 'playing', tokenField)
          },
          (reason) => { finishCommand('failed', reason) },
        )
      }
    }
  }

  return {
    currentOwner: () => ownerToken,
    claimOwner({ expectedOwner }) {
      if (expectedOwner !== null && (typeof expectedOwner !== 'string' || expectedOwner.length === 0)) {
        return Promise.reject(new TypeError('invalid pet owner claim'))
      }
      if (ownerToken !== expectedOwner) return Promise.reject(new Error('pet owner claim conflict'))
      retireAllSlots()
      ownerClaimMode = true
      ownerToken = `web-owner-${randomUUID()}`
      return Promise.resolve({ ownerToken })
    },
    open(request) {
      if (!isAuthorized(request.ownerToken)) return unauthorized()
      const petId = request.petId ?? DEFAULT_PET_KEY
      const existing = slots.get(petId)
      if (existing !== undefined && request.generation < existing.generation) return staleGeneration()
      const generationChanged = existing !== undefined && request.generation > existing.generation
      const slot = ensureSlot(petId, request.generation)
      if (generationChanged) {
        slot.panelCtrl.clearChatInputs()
        resetSlotLifecycleState(slot)
        slot.bubbleCtrl.clearPendingTodoConfirms()
        slot.root.dataset.workState = 'idle'
      }
      slot.visible = request.visible !== false
      slot.root.dataset.hidden = slot.visible ? 'false' : 'true'
      if (request.bounds?.width !== undefined) slot.requestedWidth = request.bounds.width
      const size = clampWebSize(slot.requestedWidth)
      if (request.home !== undefined) updateSlotHome(slot, request.home)
      syncSlotLayoutOrDefer(slot, size)
      if (slot.visible && slot.active !== undefined && slot.currentObjectUrl === undefined) {
        playBaseLoop(slot)
        motion.armIdleLoop(slot)
      }
      const tokenField = request.ownerToken ?? ownerToken ?? undefined
      const ownerPayload = tokenField === undefined ? {} : { ownerToken: tokenField }
      queueMicrotask(() => {
        if (disposed) return
        emit({ type: 'ready', generation: request.generation, petId, ...ownerPayload })
        emit({ type: 'visibility-state', generation: request.generation, visible: slot.visible, petId, ...ownerPayload })
        emit({ type: 'sleep-state', generation: request.generation, sleeping: slot.sleeping, petId, ...ownerPayload })
      })
      return Promise.resolve({ generation: request.generation })
    },
    hide(petId, generation, providedToken) {
      if (!isAuthorized(providedToken)) return unauthorized()
      if (petId !== undefined && generation !== undefined) {
        const existing = slots.get(petId)
        if (existing !== undefined && existing.generation !== generation) return staleGeneration()
      }
      const targets = petId !== undefined ? [slots.get(petId)] : [...slots.values()]
      for (const slot of targets) {
        if (!slot || (generation !== undefined && slot.generation !== generation)) continue
        clearIdleLoop(slot)
        slot.panelCtrl.hide()
        resetSlotLifecycleState(slot)
        clearVideoSource(slot)
        slot.visible = false
        slot.root.dataset.hidden = 'true'
        slot.assetCache.revokeAll()
        emit({
          type: 'visibility-state', generation: slot.generation, visible: false, petId: slot.petId,
          ...(providedToken === undefined ? {} : { ownerToken: providedToken }),
        })
      }
      return Promise.resolve()
    },
    async preview(appearance: PetDesktopAppearance) {
      if (!isAuthorized(appearance.ownerToken)) return unauthorized()
      const petId = appearance.petId ?? DEFAULT_PET_KEY
      const existing = slots.get(petId)
      if (existing !== undefined && appearance.generation < existing.generation) return staleGeneration()
      await previewCarrierAppearance({ slot: ensureSlot(petId, appearance.generation), appearance, isDisposed: () => disposed })
    },
    async present(appearance: PetDesktopAppearance) {
      if (!isAuthorized(appearance.ownerToken)) return unauthorized()
      const petId = appearance.petId ?? DEFAULT_PET_KEY
      const existing = slots.get(petId)
      if (existing !== undefined && appearance.generation < existing.generation) return staleGeneration()
      const slot = ensureSlot(petId, appearance.generation)
      await prepareCarrierAppearance({
        slot,
        petId,
        appearance,
        tokenField: appearance.ownerToken ?? ownerToken ?? undefined,
        isDisposed: () => disposed,
        emit,
      })
    },
    activate(decision: PetAppearanceDecision) {
      if (!isAuthorized(decision.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(decision.petId, decision.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      activateCarrierAppearance({
        slot: resolved.slot,
        petId: resolved.petId,
        decision,
        tokenField: decision.ownerToken ?? ownerToken ?? undefined,
        isDisposed: () => disposed,
        armIdleLoop: (slot) => { motion.armIdleLoop(slot) },
        emit,
      })
      return Promise.resolve()
    },
    discard(decision: PetAppearanceDecision) {
      if (!isAuthorized(decision.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(decision.petId, decision.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      discardCarrierAppearance(resolved.slot, decision)
      return Promise.resolve()
    },
    command(cmd: PetDesktopCommand) {
      if (!isAuthorized(cmd.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(cmd.petId, cmd.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      applyCommand(resolved.slot, resolved.petId, cmd, cmd.ownerToken ?? ownerToken ?? undefined)
      return Promise.resolve()
    },
    notice(request) {
      if (!isAuthorized(request.ownerToken)) return unauthorized()
      const resolved = resolveExistingSlot(request.petId, request.generation)
      if (resolved === null) return Promise.resolve()
      if (resolved instanceof Promise) return resolved
      applyCarrierSlotNotice({
        slot: resolved.slot,
        request,
        tokenField: request.ownerToken ?? ownerToken ?? undefined,
        armIdleLoop: (slot) => { motion.armIdleLoop(slot) },
      })
      return Promise.resolve()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      disposeThemeWatcher()
      motion.dispose()
      disposeWindowBridge()
      layout.dispose()
      retireAllSlots()
      listeners.clear()
      ownerToken = null
      ownerClaimMode = false
    },
  }
}
