/** Per-slot pointer drag/slingshot physics, tactile hitbox/affect escalation, keyboard, and file-drop handlers. */
import { isImeComposing } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PetDesktopEvent, PetDroppedInlineImage } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta } from '@deepseek-ai/dsh-avenlo-pet/types'
import { chooseClick, chooseDrag } from './schedule.ts'
import {
  bytesToBase64,
  clearIdleLoop,
  clearImpactTimers,
  DROP_TEXT_EXT_RE,
  findPreferredClip,
  getStageCenter,
  MAX_DROP_IMAGE_BYTES,
  MAX_DROP_TEXT_BYTES,
  playBaseLoop,
  playClip,
  POKE_WINDOW_MS,
  prefersReducedMotion,
  PROTEST_CLIP_NAMES,
  resetStageGaze,
  saveDraggedPosition,
  TAIL_SLAP_CLIP_NAMES,
  TAIL_SLAP_COOLDOWN_MS,
  TAIL_SLAP_FALLBACK_IMPACT_DELAY_MS,
  TAIL_SLAP_IMPACT_FRAME_DELAY_MS,
  TAIL_SLAP_SCREEN_CLIP,
  type PetSlot,
  type PetSlotState,
  type WebPetAffectPhase,
} from './web-pet-carrier-assets.ts'
import type { PetCopy } from './web-pet-carrier-bubble.ts'
import {
  computeAnchorBounds,
  type WebPetLayoutController,
} from './web-pet-carrier-layout.ts'
import {
  clearStageTilt,
  setMotionKind,
  startStageSquash,
  stopActiveMotion,
  triggerRootShake,
  type WebPetMotionController,
} from './web-pet-carrier-motion.ts'
import {
  acquirePointerCaptureSafe,
  clampPointToBounds,
  createDragSelectionLock,
  measureLiveDragBounds,
  releasePointerCaptureSafe,
} from './web-pet-drag-guard.ts'
import {
  clickScore,
  DRAG_THRESHOLD,
  estimateReleaseVelocity,
  pullAngle,
  SCORE_MIN_SPEED,
  SLINGSHOT_DOUBLE_MS,
  slingshotPower,
  slingshotVelocity,
  springStep,
  SQ_SQUASH,
  toWebPhysicsParams,
  trimDragTrail,
  type WebDragSample,
} from './web-pet-physics.ts'
import {
  hasRichAffectCatalog,
  WEB_TICKLE_LINE,
  WEB_WAKE_LINE,
} from './web-pet-reactions.ts'

/** Carrier dependencies required to wire stage drag, tactile hitbox, and file-drop interactions for one slot. */
export interface WebPetSlotInteractionHost {
  readonly slot: PetSlot
  readonly hitbox: HTMLDivElement
  readonly copy: PetCopy
  readonly layout: WebPetLayoutController
  readonly motion: WebPetMotionController
  isDisposed(): boolean
  canPlayLocalSfx(): boolean
  cancelActiveHostCommand(slot: PetSlotState): void
  setAffectPhase(slot: PetSlotState, phase: WebPetAffectPhase): void
  toggleSleep(slot: PetSlot): void
  emitWithOwner(slot: PetSlotState, event: PetDesktopEvent): void
}

/** Cleanup handle for window-level drag listeners bound to one Web pet slot. */
export interface WebPetSlotInteractionHandle {
  dispose(): void
}

interface ActiveDragGesture {
  pointerId: number
  startX: number
  startY: number
  origX: number
  origY: number
  lastX: number
  lastY: number
  lastAt: number
  springX: number
  springY: number
  targetX: number
  targetY: number
  springVx: number
  springVy: number
  followRafId: number | undefined
  followLastAt: number
  followTicked: boolean
  capturedEl: HTMLElement | null
  tiltDeg: number
  moved: boolean
  sawPrimaryButton: boolean
  sling: boolean
  catchScoreFired: boolean
  anchorX: number
  anchorY: number
  trail: WebDragSample[]
}

/**
 * Bind pointer drag/slingshot physics, tactile hitbox gestures, keyboard activation, and file drop to a slot.
 * @param host Slot references and carrier callbacks.
 * @returns Handle whose `dispose()` detaches global drag listeners and cancels active drag follow loops.
 */
export function bindSlotStageInteractions(host: WebPetSlotInteractionHost): WebPetSlotInteractionHandle {
  const { slot, hitbox, copy, layout, motion } = host
  const { root, stage, bubbleCtrl, panelCtrl, voicePack, reactions, stageFx } = slot

  let dragStart: ActiveDragGesture | null = null
  let lastHandledPointerEvent: PointerEvent | null = null
  const dragSelectionLock = createDragSelectionLock(() => dragStart !== null)

  const stopDragFollow = (active: ActiveDragGesture | null): void => {
    if (active === null || active.followRafId === undefined) return
    if (typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(active.followRafId)
    }
    active.followRafId = undefined
  }

  const releaseDragCapture = (active: ActiveDragGesture | null): void => {
    if (active === null || active.capturedEl === null) return
    releasePointerCaptureSafe(active.capturedEl, active.pointerId)
    active.capturedEl = null
  }

  const updateDragVisualTilt = (active: ActiveDragGesture, velX: number, dtSec: number): void => {
    if (prefersReducedMotion()) return
    if (slot.tiltAnimation !== undefined) {
      slot.tiltAnimation.cancel()
      slot.tiltAnimation = undefined
    }
    const targetTiltDeg = Math.max(-16, Math.min(16, velX / 130))
    const alpha = 1 - Math.exp(-dtSec / 0.055)
    active.tiltDeg += (targetTiltDeg - active.tiltDeg) * alpha
    slot.stage.style.transformOrigin = '50% 20%'
    slot.stage.style.transform = Math.abs(active.tiltDeg) > 0.08
      ? `rotateZ(${active.tiltDeg.toFixed(2)}deg)`
      : ''
  }

  const updateSlingshotVisual = (active: ActiveDragGesture): void => {
    if (!active.sling) return
    const curCenter = getStageCenter(slot)
    const pullDist = Math.hypot(curCenter.x - active.anchorX, curCenter.y - active.anchorY)
    stageFx.setSlingshotLine({
      anchorX: active.anchorX,
      anchorY: active.anchorY,
      currentX: curCenter.x,
      currentY: curCenter.y,
      power: slingshotPower(pullDist, curCenter.width || slot.bounds.width),
    })
  }

  const ensureDragFollow = (active: ActiveDragGesture): void => {
    if (active.followRafId !== undefined || typeof window.requestAnimationFrame !== 'function') return
    active.followLastAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const stepFollow = (frameTime: number): void => {
      if (host.isDisposed() || dragStart !== active || !active.moved) {
        active.followRafId = undefined
        return
      }
      active.followTicked = true
      const dt = Math.min(Math.max((frameTime - active.followLastAt) / 1000, 0.004), 1 / 30)
      active.followLastAt = frameTime
      const liveBounds = measureLiveDragBounds(slot, layout.getLeftSidebarAvoidanceWidth())
      const clampedTarget = clampPointToBounds(active.targetX, active.targetY, liveBounds)
      active.targetX = clampedTarget.x
      active.targetY = clampedTarget.y
      const power = toWebPhysicsParams(slot.physics).throwPower
      active.springVx = springStep(active.springVx, active.springX, active.targetX, dt, power)
      active.springVy = springStep(active.springVy, active.springY, active.targetY, dt, power)
      const clampedPos = clampPointToBounds(
        active.springX + active.springVx * dt,
        active.springY + active.springVy * dt,
        liveBounds,
      )
      active.springX = clampedPos.x
      active.springY = clampedPos.y
      if (Math.abs(active.targetX - active.springX) < 0.25 && Math.abs(active.targetY - active.springY) < 0.25) {
        active.springX = active.targetX
        active.springY = active.targetY
        active.springVx = 0
        active.springVy = 0
      }
      layout.applyFreePosition(slot, active.springX, active.springY)
      updateDragVisualTilt(active, active.springVx, dt)
      updateSlingshotVisual(active)
      active.followRafId = window.requestAnimationFrame(stepFollow)
    }
    active.followRafId = window.requestAnimationFrame(stepFollow)
  }

  const detachWindowDragListeners = (): void => {
    window.removeEventListener('pointermove', onWindowDragPointerMove, true)
    window.removeEventListener('pointerup', onWindowDragPointerUp, true)
    window.removeEventListener('pointercancel', onWindowDragPointerCancel, true)
    window.removeEventListener('blur', onWindowDragBlur)
    document.removeEventListener('visibilitychange', onDocumentDragVisibilityChange)
  }

  const abortActiveDrag = (): void => {
    if (dragStart === null) return
    const activeDrag = dragStart
    dragStart = null
    stopDragFollow(activeDrag)
    releaseDragCapture(activeDrag)
    detachWindowDragListeners()
    dragSelectionLock.release()
    slot.dragging = false
    stageFx.setSlingshotLine(null)
  }
  slot.cancelActiveDrag = abortActiveDrag

  const activateHitbox = (clientX?: number, clientY?: number): void => {
    panelCtrl.openDock()
    panelCtrl.scheduleCloseDock(3200)
    if (slot.sleeping && slot.softSleeping) {
      slot.softSleeping = false
      slot.sleeping = false
      slot.sleepPhase = 'awake'
      voicePack.play('tap')
      bubbleCtrl.showIfUnlocked(WEB_WAKE_LINE, 3000, 'wake')
      panelCtrl.updateSleepButton()
      playBaseLoop(slot)
      motion.armIdleLoop(slot)
      host.emitWithOwner(slot, { type: 'sleep-state', generation: slot.generation, sleeping: false })
      return
    }
    if (slot.sleeping) {
      voicePack.play('tap')
      host.toggleSleep(slot)
      return
    }
    host.cancelActiveHostCommand(slot)
    clearIdleLoop(slot)
    const actions = slot.active?.catalog.actions ?? []
    const richAffect = hasRichAffectCatalog(actions)
    const rect = hitbox.getBoundingClientRect()
    const relY = clientY !== undefined && rect.height > 0 ? (clientY - rect.top) / rect.height : -1
    const center = getStageCenter(slot)
    const fxX = clientX !== undefined && Number.isFinite(clientX) && clientX > 0 ? clientX : center.x
    const fxY = clientY !== undefined && Number.isFinite(clientY) && clientY > 0 ? clientY : center.y - center.height * 0.18
    const nowClick = Date.now()
    const playResolvedClip = (clip: PetActionMeta | undefined, onDone?: () => void): boolean => {
      const finish = onDone ?? (() => { playBaseLoop(slot); motion.armIdleLoop(slot) })
      if (clip !== undefined && slot.active?.assets.has(clip.name) === true) {
        slot.recentClickNames.push(clip.name)
        if (slot.recentClickNames.length > 6) slot.recentClickNames.shift()
        playClip(slot, clip.name, false, finish)
        return true
      }
      const names = slot.active?.actionNames ?? []
      if (names.length > 0) {
        const picked = names[Math.floor(Math.random() * names.length)]
        if (picked !== undefined) {
          playClip(slot, picked, false, finish)
          return true
        }
      }
      if (onDone === undefined) finish()
      return false
    }

    // 温柔摸头可随时将赌气 / 警告 / 抗议状态哄回常态，并平滑消散碎屏裂纹。
    const isHeadZone = relY >= 0 && relY <= 0.34
    if (isHeadZone && (slot.affectPhase === 'sulking' || slot.affectPhase === 'warn' || slot.affectPhase === 'protest')) {
      clearImpactTimers(slot)
      slot.awakeClickTimes.length = 0
      slot.tickleClickTimes.length = 0
      host.setAffectPhase(slot, 'normal')
      stageFx.soothe()
      stageFx.burstHearts(fxX, fxY, 5)
      voicePack.play('tap')
      const coaxClip = reactions.pickHeadPatClip(actions, slot.recentClickNames, slot.facing)
        ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
      playResolvedClip(coaxClip)
      bubbleCtrl.showIfUnlocked('好吧好吧，摸这么温柔就消气啦~', 4200, 'petting')
      host.emitWithOwner(slot, {
        type: 'gesture',
        generation: slot.generation,
        kind: 'soothe',
        gestureId: ++slot.gestureId,
      })
      return
    }

    // 常态下温柔摸头不触发连戳生气升级，保持暖心抚摸与周期性 petting 手势上报。
    if (richAffect && isHeadZone && slot.affectPhase === 'normal') {
      slot.awakeClickTimes.length = 0
      slot.tickleClickTimes.length = 0
      startStageSquash(slot, SQ_SQUASH, 'floor')
      const headClip = reactions.pickHeadPatClip(actions, slot.recentClickNames, slot.facing)
        ?? chooseClick(actions, Math.random, slot.recentClickNames)
      playResolvedClip(headClip)
      stageFx.burstHearts(fxX, fxY, 3)
      voicePack.play('tap')
      const headLine = reactions.nextHeadPatLine(nowClick)
      if (headLine !== undefined) bubbleCtrl.showIfUnlocked(headLine, 3600, 'petting')
      if (nowClick - slot.lastPettingAt >= 30_000) {
        slot.lastPettingAt = nowClick
        host.emitWithOwner(slot, {
          type: 'gesture',
          generation: slot.generation,
          kind: 'petting',
          gestureId: ++slot.gestureId,
        })
      }
      return
    }

    // 背身赌气中继续戳身子：维持背身抗议，提示摸头或投喂冰西瓜哄好。
    if (slot.affectPhase === 'sulking') {
      voicePack.play('tap')
      stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.28, 'anger')
      const sulkClip = findPreferredClip(slot, PROTEST_CLIP_NAMES)
        ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
      playResolvedClip(sulkClip)
      bubbleCtrl.showIfUnlocked('哼，背过去生闷气了……摸摸头或者喂块冰西瓜才哄得好！', 4600, 'protest')
      return
    }

    if (richAffect && relY >= 0.52 && relY <= 0.88 && slot.affectPhase !== 'tail-slap') {
      while (slot.tickleClickTimes.length > 0 && nowClick - (slot.tickleClickTimes[0] ?? 0) > POKE_WINDOW_MS) {
        slot.tickleClickTimes.shift()
      }
      slot.tickleClickTimes.push(nowClick)
      // 前两次轻挠痒痒笑嘻嘻回应；高频连戳腹部则顺滑接入正常怒气升级，不再永久吞掉戳击。
      if (slot.tickleClickTimes.length <= 2) {
        voicePack.play('tap')
        stageFx.burstSparkles(fxX, fxY, 3)
        const tickleClip = reactions.pickClipByNames(actions, ['点击回应-挠痒咯咯笑', '点击回应-开心跃动'], slot.recentClickNames, slot.facing)
          ?? chooseClick(actions, Math.random, slot.recentClickNames)
        playResolvedClip(tickleClip)
        bubbleCtrl.showIfUnlocked(WEB_TICKLE_LINE, 3800, 'tickle')
        host.emitWithOwner(slot, {
          type: 'gesture',
          generation: slot.generation,
          kind: 'tickle',
          gestureId: ++slot.gestureId,
        })
        return
      }
    }

    while (slot.awakeClickTimes.length > 0 && nowClick - (slot.awakeClickTimes[0] ?? 0) > POKE_WINDOW_MS) {
      slot.awakeClickTimes.shift()
    }
    slot.awakeClickTimes.push(nowClick)
    const pokeCount = slot.awakeClickTimes.length

    // L3：6 秒内连戳第 6 下 → 巨尾拍屏第四面墙碎裂 + 碎屏音效 + 根容器阻尼轻震，收尾转 L4 背身赌气。
    if (pokeCount >= 6) {
      slot.awakeClickTimes.length = 0
      slot.tickleClickTimes.length = 0
      const canTailSlap = nowClick - slot.lastTailSlapAt >= TAIL_SLAP_COOLDOWN_MS
      if (canTailSlap) {
        slot.lastTailSlapAt = nowClick
        clearImpactTimers(slot)
        host.setAffectPhase(slot, 'tail-slap')
        const tailSlapClip = findPreferredClip(slot, TAIL_SLAP_CLIP_NAMES)
          ?? findPreferredClip(slot, ['点击回应-傲娇生气'])
          ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
        voicePack.play('tap')
        bubbleCtrl.showIfUnlocked('忍无可忍啦！吃大肥鱼一记巨尾拍屏——啪！！', 5200, 'protest')
        host.emitWithOwner(slot, {
          type: 'gesture',
          generation: slot.generation,
          kind: 'tail-slap',
          gestureId: ++slot.gestureId,
        })
        const impactDelayMs = tailSlapClip?.name === TAIL_SLAP_SCREEN_CLIP
          ? TAIL_SLAP_IMPACT_FRAME_DELAY_MS
          : TAIL_SLAP_FALLBACK_IMPACT_DELAY_MS
        const startedClip = playResolvedClip(tailSlapClip, () => {
          if (host.isDisposed() || slot.sleeping) return
          if (slot.affectPhase === 'tail-slap') {
            host.setAffectPhase(slot, 'sulking')
          }
          playBaseLoop(slot)
          motion.armIdleLoop(slot)
        })
        slot.impactTimer = setTimeout(() => {
          slot.impactTimer = undefined
          if (host.isDisposed() || !slot.visible || slot.sleeping) return
          if (slot.affectPhase !== 'tail-slap' && slot.affectPhase !== 'sulking') return
          const impact = getStageCenter(slot)
          const offsetX = slot.facing === 'right' ? impact.width * 0.44 : -impact.width * 0.44
          stageFx.triggerTailSlapShatter(impact.x + offsetX, impact.y - impact.height * 0.06)
          if (host.canPlayLocalSfx()) stageFx.playShatterSound()
          triggerRootShake(slot)
          if (!startedClip && slot.affectPhase === 'tail-slap') {
            host.setAffectPhase(slot, 'sulking')
            playBaseLoop(slot)
          }
        }, impactDelayMs)
        return
      }
      host.setAffectPhase(slot, 'sulking')
      voicePack.play('tap')
      stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.28, 'anger')
      const protestClip = findPreferredClip(slot, PROTEST_CLIP_NAMES)
        ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
      playResolvedClip(protestClip)
      bubbleCtrl.showIfUnlocked('哼，背过去生闷气了……摸摸头或者喂块冰西瓜才哄得好！', 4600, 'protest')
      return
    }

    // L2：连戳第 5 下 → 抗议动作 + 青筋微粒。
    if (pokeCount === 5) {
      host.setAffectPhase(slot, 'protest')
      voicePack.play('tap')
      stageFx.spawnEmote(center.x + center.width * 0.18, center.y - center.height * 0.26, 'anger')
      const protestClip = findPreferredClip(slot, PROTEST_CLIP_NAMES)
        ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
      playResolvedClip(protestClip)
      bubbleCtrl.showIfUnlocked('喂！真的别戳了哦，本鱼要生气甩尾巴了！', 4400, 'protest')
      return
    }

    // L1：连戳第 4 下 → 傲娇警告 + 音符微粒。
    if (pokeCount === 4) {
      host.setAffectPhase(slot, 'warn')
      voicePack.play('tap')
      stageFx.spawnEmote(fxX, fxY - 10, 'note')
      const warnClip = findPreferredClip(slot, ['点击回应-傲娇生气'])
        ?? (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
      playResolvedClip(warnClip)
      bubbleCtrl.showIfUnlocked('别再戳啦，再戳大肥鱼要晕了啦！', 4200, 'protest')
      return
    }

    const isHeadPat = richAffect && isHeadZone && pokeCount < 3
    const clickAction = isHeadPat
      ? (reactions.pickHeadPatClip(actions, slot.recentClickNames, slot.facing)
        ?? chooseClick(actions, Math.random, slot.recentClickNames))
      : (slot.active ? chooseClick(actions, Math.random, slot.recentClickNames) : undefined)
    startStageSquash(slot, SQ_SQUASH, 'floor')
    playResolvedClip(clickAction)

    if (pokeCount >= 3 && nowClick - slot.lastPettingAt >= 30_000) {
      slot.lastPettingAt = nowClick
      voicePack.play('tap')
      stageFx.burstHearts(fxX, fxY, 4)
      const line = richAffect
        ? reactions.nextPettingLine()
        : (slot.pettingCursor++ % 2 === 0 ? copy.pettingTicklish : copy.pettingWarm)
      bubbleCtrl.showIfUnlocked(line, 4000, 'petting')
      host.emitWithOwner(slot, {
        type: 'gesture',
        generation: slot.generation,
        kind: 'petting',
        gestureId: ++slot.gestureId,
      })
      return
    }

    if (isHeadPat) {
      stageFx.burstHearts(fxX, fxY, 3)
      voicePack.play('tap')
    } else {
      stageFx.burstSparkles(fxX, fxY, 2)
      voicePack.play('tap')
    }
    const reactionLine = isHeadPat
      ? reactions.nextHeadPatLine(nowClick)
      : reactions.nextTapLine(nowClick, {
        hour: new Date(nowClick).getHours(),
        energy: slot.companionState?.mood?.energy,
        warmth: slot.companionState?.mood?.warmth,
        hunger: slot.companionState?.vitals?.hunger,
        sleepiness: slot.companionState?.vitals?.sleepiness,
        resting: slot.companionState?.resting,
      })
    if (reactionLine !== undefined) {
      bubbleCtrl.showIfUnlocked(reactionLine, 3500, 'tap')
    }
  }

  const finishPointerGesture = (clientX: number, clientY: number, cancelled: boolean): void => {
    if (dragStart === null) return
    const activeDrag = dragStart
    dragStart = null
    stopDragFollow(activeDrag)
    releaseDragCapture(activeDrag)
    detachWindowDragListeners()
    dragSelectionLock.release()
    slot.dragging = false
    stageFx.setSlingshotLine(null)
    if (cancelled) {
      clearStageTilt(slot, true)
      if (activeDrag.moved) {
        setMotionKind(slot, 'idle')
        playBaseLoop(slot)
        motion.armIdleLoop(slot)
      }
      return
    }
    if (!activeDrag.moved) {
      if (activeDrag.catchScoreFired) {
        const liveBounds = measureLiveDragBounds(slot, layout.getLeftSidebarAvoidanceWidth())
        const settled = clampPointToBounds(slot.bounds.x, slot.bounds.y, liveBounds)
        if (slot.root.dataset.narrowCollapsed === 'true') {
          layout.applyDraggedPosition(slot, settled.x, settled.y)
        } else {
          layout.applySettledDragPosition(slot, settled.x, settled.y, liveBounds)
        }
        bubbleCtrl.syncPlacement()
        saveDraggedPosition(slot.petId, slot.bounds.x, slot.bounds.y)
        playBaseLoop(slot)
        motion.armIdleLoop(slot)
        return
      }
      activateHitbox(clientX, clientY)
      return
    }
    const nowUp = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const lastSample = activeDrag.trail[activeDrag.trail.length - 1]
    if (lastSample === undefined || lastSample.x !== clientX || lastSample.y !== clientY) {
      activeDrag.trail.push({ t: nowUp, x: clientX, y: clientY })
      activeDrag.trail = trimDragTrail(activeDrag.trail, nowUp)
    }
    const physicsParams = toWebPhysicsParams(slot.physics)
    let launchVelocity: { vx: number; vy: number } | null = null
    if (activeDrag.sling) {
      const curCenter = getStageCenter(slot)
      const pullX = curCenter.x - activeDrag.anchorX
      const pullY = curCenter.y - activeDrag.anchorY
      const dist = Math.hypot(pullX, pullY)
      const power = slingshotPower(dist, curCenter.width || slot.bounds.width)
      if (power >= 0.16) {
        launchVelocity = slingshotVelocity(pullAngle(pullX, pullY), power, physicsParams.throwPower)
      }
    } else if (slot.physics.shakeThrow) {
      launchVelocity = estimateReleaseVelocity(activeDrag.trail, nowUp, physicsParams)
    }

    if (launchVelocity !== null && Math.hypot(launchVelocity.vx, launchVelocity.vy) >= 1 && !prefersReducedMotion()) {
      clearStageTilt(slot, false)
      saveDraggedPosition(slot.petId, slot.bounds.x, slot.bounds.y)
      const center = getStageCenter(slot)
      stageFx.burstSparkles(center.x, center.y, 3)
      motion.startFlight(slot, launchVelocity.vx, launchVelocity.vy)
      return
    }

    clearStageTilt(slot, true)
    setMotionKind(slot, 'idle')
    const liveBounds = measureLiveDragBounds(slot, layout.getLeftSidebarAvoidanceWidth())
    const settled = clampPointToBounds(activeDrag.targetX, activeDrag.targetY, liveBounds)
    if (slot.root.dataset.narrowCollapsed === 'true') {
      layout.applyDraggedPosition(slot, settled.x, settled.y)
    } else {
      layout.applySettledDragPosition(slot, settled.x, settled.y, liveBounds)
    }
    bubbleCtrl.syncPlacement()
    saveDraggedPosition(slot.petId, slot.bounds.x, slot.bounds.y)
    startStageSquash(slot, 0.82, 'floor')
    playBaseLoop(slot)
    motion.armIdleLoop(slot)
  }

  const handlePointerMoveEvent = (event: PointerEvent): void => {
    if (event === lastHandledPointerEvent) return
    lastHandledPointerEvent = event
    if (!dragStart || dragStart.pointerId !== event.pointerId || slot.fixed) return
    if (dragStart.sawPrimaryButton && (event.buttons & 1) === 0) {
      finishPointerGesture(event.clientX, event.clientY, false)
      return
    }
    const nowMove = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const dx = event.clientX - dragStart.startX
    const dy = event.clientY - dragStart.startY
    const dragBounds = measureLiveDragBounds(slot, layout.getLeftSidebarAvoidanceWidth())
    const nextPos = clampPointToBounds(dragStart.origX + dx, dragStart.origY + dy, dragBounds)
    const nextX = nextPos.x
    const nextY = nextPos.y
    if (!dragStart.moved) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD) return
      dragStart.moved = true
      slot.dragging = true
      slot.userDragged = true
      setMotionKind(slot, 'drag')
      host.cancelActiveHostCommand(slot)
      clearIdleLoop(slot)
      resetStageGaze(slot)
      if (!slot.sleeping) {
        const dragAction = chooseDrag(slot.active?.catalog.actions ?? [])
        if (dragAction !== undefined && slot.active?.assets.has(dragAction.name) === true) {
          playClip(slot, dragAction.name, true)
        }
      }
    }
    if (event.cancelable) {
      event.preventDefault()
    }
    dragStart.trail.push({ t: nowMove, x: event.clientX, y: event.clientY })
    dragStart.trail = trimDragTrail(dragStart.trail, nowMove)
    const dtSec = Math.max(0.016, (nowMove - dragStart.lastAt) / 1000)
    const visualTiltVx = (nextX - dragStart.lastX) / dtSec
    dragStart.lastX = nextX
    dragStart.lastY = nextY
    dragStart.lastAt = nowMove
    dragStart.targetX = nextX
    dragStart.targetY = nextY

    // 首帧或合成单测同步落位与视觉摆角，不注入瞬时初速，避免首帧过冲与次帧反向回退。
    if (!dragStart.followTicked) {
      dragStart.springX = nextX
      dragStart.springY = nextY
      dragStart.springVx = 0
      dragStart.springVy = 0
      layout.applyFreePosition(slot, nextX, nextY)
      updateDragVisualTilt(dragStart, visualTiltVx, dtSec)
    }
    updateSlingshotVisual(dragStart)
    ensureDragFollow(dragStart)
  }

  function onWindowDragPointerMove(event: PointerEvent): void {
    handlePointerMoveEvent(event)
  }

  function onWindowDragPointerUp(event: PointerEvent): void {
    if (event === lastHandledPointerEvent) return
    lastHandledPointerEvent = event
    if (!dragStart || dragStart.pointerId !== event.pointerId) return
    finishPointerGesture(event.clientX, event.clientY, false)
  }

  function onWindowDragPointerCancel(event: PointerEvent): void {
    if (event === lastHandledPointerEvent) return
    lastHandledPointerEvent = event
    if (dragStart?.pointerId === event.pointerId) {
      finishPointerGesture(event.clientX, event.clientY, true)
    }
  }

  function onWindowDragBlur(): void {
    if (dragStart !== null) finishPointerGesture(dragStart.lastX, dragStart.lastY, true)
  }

  function onDocumentDragVisibilityChange(): void {
    if (document.hidden && dragStart !== null) finishPointerGesture(dragStart.lastX, dragStart.lastY, true)
  }

  const onLostPointerCapture = (event: PointerEvent): void => {
    if (dragStart === null || dragStart.pointerId !== event.pointerId || dragStart.capturedEl !== event.currentTarget) return
    dragStart.capturedEl = null
    finishPointerGesture(dragStart.lastX, dragStart.lastY, true)
  }
  stage.addEventListener('lostpointercapture', onLostPointerCapture)
  hitbox.addEventListener('lostpointercapture', onLostPointerCapture)

  const onWindowMouseUpFallback = (event: MouseEvent): void => {
    if (dragStart === null || event.button !== 0 || event.buttons !== 0) return
    finishPointerGesture(event.clientX, event.clientY, false)
  }
  window.addEventListener('mouseup', onWindowMouseUpFallback, true)

  const preventPrimaryMouseDown = (event: MouseEvent): void => {
    if (event.button === 0) event.preventDefault()
  }
  const preventNativeDragStart = (event: Event): void => {
    event.preventDefault()
  }
  stage.addEventListener('mousedown', preventPrimaryMouseDown)
  hitbox.addEventListener('mousedown', preventPrimaryMouseDown)
  stage.addEventListener('dragstart', preventNativeDragStart)
  hitbox.addEventListener('dragstart', preventNativeDragStart)

  stage.addEventListener('pointerdown', (event) => {
    if (slot.clickSound) {
      voicePack.unlock()
      stageFx.unlockAudio()
    }
    if (event.button !== 0) return
    event.preventDefault()
    if (dragStart !== null) {
      stopDragFollow(dragStart)
      releaseDragCapture(dragStart)
      detachWindowDragListeners()
      dragSelectionLock.release()
      dragStart = null
    }
    dragSelectionLock.acquire()
    let catchScoreFired = false
    if (slot.motionKind === 'flight' && slot.flightVelocity !== null) {
      const speed = Math.hypot(slot.flightVelocity.vx, slot.flightVelocity.vy)
      if (speed >= SCORE_MIN_SPEED) {
        const score = clickScore(speed, slot.bounds.width)
        stageFx.spawnCatchScore(event.clientX, event.clientY, score, speed, slot.bounds.width)
        voicePack.play('tap')
        startStageSquash(slot, SQ_SQUASH, 'floor')
        catchScoreFired = true
      }
    }
    if (slot.motionKind !== 'idle') {
      stopActiveMotion(slot)
    }
    const nowDown = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const sling = !slot.fixed && !catchScoreFired && nowDown - slot.lastPressAt < SLINGSHOT_DOUBLE_MS
    slot.lastPressAt = sling ? 0 : nowDown
    const rect = root.getBoundingClientRect()
    const hasLayoutBox = rect.width > 0 || rect.height > 0
    const fallback = slot.userDragged
      ? slot.bounds
      : computeAnchorBounds(slot.bounds.width, slot.home, layout.getRightbarAvoidanceWidth())
    const origX = hasLayoutBox ? rect.left : fallback.x
    const origY = hasLayoutBox ? rect.top : fallback.y
    const center = getStageCenter(slot)
    const captureTarget: HTMLElement = event.target === hitbox ? hitbox : stage
    const capturedEl = acquirePointerCaptureSafe(captureTarget, stage, event.pointerId)
    dragStart = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX,
      origY,
      lastX: origX,
      lastY: origY,
      lastAt: nowDown,
      springX: origX,
      springY: origY,
      targetX: origX,
      targetY: origY,
      springVx: 0,
      springVy: 0,
      followRafId: undefined,
      followLastAt: nowDown,
      followTicked: false,
      capturedEl,
      tiltDeg: 0,
      moved: false,
      sawPrimaryButton: (event.buttons & 1) === 1,
      sling,
      catchScoreFired,
      anchorX: center.x,
      anchorY: center.y,
      trail: [{ t: nowDown, x: event.clientX, y: event.clientY }],
    }
    window.addEventListener('pointermove', onWindowDragPointerMove, true)
    window.addEventListener('pointerup', onWindowDragPointerUp, true)
    window.addEventListener('pointercancel', onWindowDragPointerCancel, true)
    window.addEventListener('blur', onWindowDragBlur)
    document.addEventListener('visibilitychange', onDocumentDragVisibilityChange)
  })

  stage.addEventListener('pointermove', handlePointerMoveEvent)

  hitbox.addEventListener('keydown', (event) => {
    if (isImeComposing(event) || event.key === 'Process') return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    event.stopPropagation()
    if (slot.clickSound) stageFx.unlockAudio()
    activateHitbox()
  })

  stage.addEventListener('pointerup', (event) => {
    if (event === lastHandledPointerEvent) return
    lastHandledPointerEvent = event
    if (!dragStart || dragStart.pointerId !== event.pointerId) return
    finishPointerGesture(event.clientX, event.clientY, false)
  })

  stage.addEventListener('pointercancel', (event) => {
    if (event === lastHandledPointerEvent) return
    lastHandledPointerEvent = event
    if (dragStart?.pointerId === event.pointerId) {
      finishPointerGesture(event.clientX, event.clientY, true)
    }
  })

  stage.addEventListener('dragover', (event) => {
    const types = event.dataTransfer?.types
    if (types === undefined || !Array.from(types).includes('Files')) return
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    stage.dataset.dropActive = 'true'
  })

  stage.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && stage.contains(event.relatedTarget)) return
    delete stage.dataset.dropActive
  })

  stage.addEventListener('drop', (event) => {
    delete stage.dataset.dropActive
    const fileList = event.dataTransfer?.files
    if (fileList === undefined || fileList.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    if (!slot.visible || slot.sleeping) return
    const files = Array.from(fileList).slice(0, 3)
    void (async () => {
      const inlineImages: PetDroppedInlineImage[] = []
      const textChunks: string[] = []
      for (const file of files) {
        if (
          (file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp')
          && file.size > 0
          && file.size <= MAX_DROP_IMAGE_BYTES
        ) {
          try {
            const buffer = await file.arrayBuffer()
            inlineImages.push({
              name: file.name || 'image',
              mime: file.type,
              dataBase64: bytesToBase64(new Uint8Array(buffer)),
            })
          } catch (error) {
            console.debug('[ui-avenlo-pet] skipped unreadable dropped image file:', file.name, error)
          }
          continue
        }
        if (
          (file.type.startsWith('text/') || DROP_TEXT_EXT_RE.test(file.name))
          && file.size > 0
          && file.size <= MAX_DROP_TEXT_BYTES
        ) {
          try {
            const content = (await file.text()).trim()
            if (content.length > 0) {
              textChunks.push(`【${file.name || 'file'}】\n${content.slice(0, 6000)}`)
            }
          } catch (error) {
            console.debug('[ui-avenlo-pet] skipped unreadable dropped text file:', file.name, error)
          }
        }
      }
      if (host.isDisposed() || !slot.visible) return
      if (inlineImages.length === 0 && textChunks.length === 0) {
        bubbleCtrl.show(copy.webDropEmpty, 5500, 'default')
        return
      }
      bubbleCtrl.show(copy.webDropReading, 3500, 'default')
      const inlineText = textChunks.length > 0 ? textChunks.join('\n\n') : undefined
      host.emitWithOwner(slot, {
        type: 'drop-files',
        generation: slot.generation,
        paths: [],
        ...(inlineImages.length > 0 ? { inlineImages } : {}),
        ...(inlineText === undefined ? {} : { inlineText }),
        mode: 'ask',
      })
    })()
  })

  return {
    dispose() {
      if (slot.cancelActiveDrag === abortActiveDrag) slot.cancelActiveDrag = undefined
      abortActiveDrag()
      stage.removeEventListener('lostpointercapture', onLostPointerCapture)
      hitbox.removeEventListener('lostpointercapture', onLostPointerCapture)
      window.removeEventListener('mouseup', onWindowMouseUpFallback, true)
    },
  }
}
