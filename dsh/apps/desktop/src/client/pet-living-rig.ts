/**
 * 桌宠 2.5D 活体微表现阻尼引擎（PetLivingRig）。
 * 纯浏览器 DOM + requestAnimationFrame 实现：
 * 1. 60fps 纯 2D 阻尼视线视差（DOM `.pet-rig` 严格保持 0deg 直立，无 `perspective`/`rotateX`/`rotateY`/`rotateZ`；角度上限仅提供给 Live2D `poseFrame`）；
 * 2. 待机静息低频有机呼吸律动（睡眠 / 赌气 / 拖拽 / hidden / panicHidden / prefersReducedMotion 立即归零暂停）；
 * 3. 真实语音 RMS [0..1] 口型与缩放微脉冲（停止说话后 <50ms 内平滑收敛至精确零，零残留抖动）。
 * 仅作用于独立包裹层（.pet-rig）与 CSS 变量，绝不覆盖外层锚点位移、内层朝向镜像或落地挤压动画。
 */

import type { PetAvatarDriver, PetRigPoseFrame } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetBehaviorBrain, type PetBehaviorContext } from './pet-behavior-brain.ts'
import { pickDefined, prefersReducedMotion, round4 } from './pet-document-types.ts'

/** 2.5D 活体引擎抑制与状态标志补丁。 */
export interface PetLivingRigStatePatch {
  readonly sleeping?: boolean
  readonly sulking?: boolean
  readonly dragging?: boolean
  readonly hidden?: boolean
  readonly panicHidden?: boolean
}

/** 2.5D 活体引擎实时计算快照（供调试与确定性单测断言）。 */
export interface PetLivingRigSnapshot {
  readonly paused: boolean
  readonly rotateXDeg: number
  readonly rotateYDeg: number
  readonly translateXPx: number
  readonly translateYPx: number
  readonly scaleX: number
  readonly scaleY: number
  readonly voicePulse: number
  readonly breathingOffsetPx: number
  readonly transform: string
}

/** 创建 2.5D 活体微表现引擎的可选参数。 */
export interface PetLivingRigOptions {
  /** 单调毫秒时钟；默认使用所属窗口 `performance.now()`。 */
  readonly now?: () => number
  /** 视线阻尼时间常数（毫秒）；默认 90ms。 */
  readonly gazeTauMs?: number
  /** 有机呼吸频率（Hz）；默认 0.34Hz。 */
  readonly breathingHz?: number
}

/** 2.5D 活体微表现引擎控制句柄。 */
export interface PetLivingRigHandle {
  /** 绑定的专属包裹 DOM 元素（`.pet-rig`）。 */
  readonly element: HTMLElement
  /** 更新归一化鼠标视线目标，`nx` / `ny` 自动夹紧至 `[-1, 1]`。 */
  setCursorTarget(nx: number, ny: number): void
  /** 触发一次短促自然的回神/迎眸微扬（约 380ms 阻尼回落，暂停或减弱动画态下自动忽略）。 */
  pulsePresence(strength?: number): void
  /** 切换语音倾听聚焦态（DOM 保持直立，仅同步行为大脑与 Live2D 姿态）；暂停态下自动归零。 */
  setListening(active: boolean): void
  /** 更新真实语音输出 RMS 音量 `[0, 1]` 与发声激活态；停说后 `<50ms` 内精确归零。 */
  setSpeechLevel(level: number, active: boolean): void
  /** 同步睡眠、赌气、拖拽、隐藏与紧急静默状态；任一置真立即暂停并归零。 */
  setState(patch: PetLivingRigStatePatch): void
  /** 注入 4 层行为大脑的语义上下文（工作流、听写、说话、作息与情绪）。 */
  setBehaviorContext?(patch: Partial<PetBehaviorContext>): void
  /** 获取 Live2D 就绪的逐帧姿态参数。 */
  poseFrame?(): PetRigPoseFrame
  /** 挂载或替换可插拔形象驱动（如未来的 Live2D 渲染器）。 */
  attachDriver?(driver: PetAvatarDriver | null): void
  /** 读取当前帧计算快照。 */
  snapshot(): PetLivingRigSnapshot
  /** 立即停止 rAF 循环并清理样式与媒体查询监听。 */
  dispose(): void
}

/** 水平偏航角硬上限（度）：严格 <= 6deg。 */
export const MAX_RIG_ROTATE_Y_DEG = 6
/** 俯仰角硬上限（度）：严格处于 [-4deg, 4deg]。 */
export const MAX_RIG_ROTATE_X_DEG = 4
/** 停止说话后收敛回静息态的最大允许时长（毫秒）：28ms < 50ms。 */
const SPEECH_STOP_SETTLE_MS = 28
const SPEECH_ATTACK_TAU_MS = 14
const SPEECH_SILENCE_TAU_MS = 9
const PARALLAX_X_PX = 2.8
const PARALLAX_Y_PX = 1.8
const VOICE_LIFT_PX = 3.4
const PRESENCE_PULSE_MS = 380
const IDLE_FRAME_MIN_INTERVAL_MS = 50
const IDLE_BREATHING_INTERVAL_MS = 120

const IDLE_RIG_SNAPSHOT: PetLivingRigSnapshot = {
  paused: true,
  rotateXDeg: 0,
  rotateYDeg: 0,
  translateXPx: 0,
  translateYPx: 0,
  scaleX: 1,
  scaleY: 1,
  voicePulse: 0,
  breathingOffsetPx: 0,
  transform: 'none',
}

const clampZeroFallback = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : 0

const roundN = (value: number, digits: number): number => Math.round(value * digits) / digits

/**
 * 在专属 `.pet-rig` 包裹元素上挂载 2.5D 活体视线微追随与声波呼吸引擎。
 * @param element 承载 `--pet-rig-transform` 与 `--pet-voice-pulse` 的专属包裹节点。
 * @param options 可选单调时钟与阻尼参数。
 * @returns 可实时驱动视线、语音电平与抑制状态的活体引擎句柄。
 */
export function createPetLivingRig(element: HTMLElement, options: PetLivingRigOptions = {}): PetLivingRigHandle {
  const doc = element.ownerDocument
  const view = doc.defaultView
  if (!view) throw new Error('pet-living-rig: missing window view')

  const clock = options.now ?? (() => view.performance.now())
  const gazeTauMs = Math.max(16, options.gazeTauMs ?? 90)
  const breathingHz = Math.max(0, options.breathingHz ?? 0.34)

  let disposed = false
  let sleeping = false
  let sulking = false
  let dragging = false
  let hidden = false
  let panicHidden = false
  let targetNx = 0
  let targetNy = 0
  let currentNx = 0
  let currentNy = 0
  let speechActive = false
  let listening = false
  let targetSpeechLevel = 0
  let speechEnvelope = 0
  let speechStopAt: number | undefined
  let speechStopFromLevel = 0
  let presencePulseStartedAt: number | undefined
  let presencePulseStrength = 0

  const originAt = clock()
  let lastStepAt = originAt
  let lastBrainStepAt = originAt
  let rafId: number | undefined
  let speechSettleTimer: ReturnType<typeof setTimeout> | undefined
  let isZeroed = false
  const brain = createPetBehaviorBrain({ breathingHz })
  let activeDriver: PetAvatarDriver | null = null
  let latestPoseFrame: PetRigPoseFrame = brain.snapshot()
  let currentSnapshot: PetLivingRigSnapshot = IDLE_RIG_SNAPSHOT

  const isPaused = (): boolean =>
    disposed || sleeping || sulking || dragging || hidden || panicHidden || doc.hidden || prefersReducedMotion(view)

  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearSettleTimer = (): void => {
    if (speechSettleTimer !== undefined) {
      clearTimeout(speechSettleTimer)
      speechSettleTimer = undefined
    }
  }

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const clearSpeechStopState = (): void => {
    speechEnvelope = 0
    speechStopAt = undefined
    speechStopFromLevel = 0
  }

  const cancelFrame = (): void => {
    if (rafId !== undefined) {
      view.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    clearIdleTimer()
    clearSettleTimer()
  }

  const resetToZero = (): void => {
    cancelFrame()
    if (isZeroed) return
    currentNx = 0
    currentNy = 0
    targetNx = 0
    targetNy = 0
    speechActive = false
    targetSpeechLevel = 0
    clearSpeechStopState()
    presencePulseStartedAt = undefined
    presencePulseStrength = 0
    lastBrainStepAt = clock()
    brain.setContext({ speaking: false })
    brain.reset()
    latestPoseFrame = brain.step({
      dtMs: 0,
      nowMs: lastBrainStepAt,
      paused: true,
      voicePulse: 0,
      headYawDeg: 0,
      headPitchDeg: 0,
      translateXPx: 0,
      translateYPx: 0,
      scaleX: 1,
      scaleY: 1,
    })
    activeDriver?.applyPose(latestPoseFrame)
    element.style.setProperty('--pet-rig-transform', 'none')
    element.style.setProperty('--pet-voice-pulse', '0')
    element.style.transform = ''
    for (const attr of ['data-rig-speaking', 'data-rig-listening', 'data-rig-posture']) element.removeAttribute(attr)
    currentSnapshot = IDLE_RIG_SNAPSHOT
    isZeroed = true
  }

  const advanceAt = (now: number): void => {
    if (isPaused()) {
      resetToZero()
      return
    }
    isZeroed = false
    const rawDt = now - lastStepAt
    const dtMs = rawDt > 0 ? Math.min(64, rawDt) : 16.67
    lastStepAt = Math.max(lastStepAt, now)

    const gazeAlpha = 1 - Math.exp(-dtMs / gazeTauMs)
    currentNx += (targetNx - currentNx) * gazeAlpha
    currentNy += (targetNy - currentNy) * gazeAlpha
    if (Math.abs(targetNx - currentNx) < 0.0008) currentNx = targetNx
    if (Math.abs(targetNy - currentNy) < 0.0008) currentNy = targetNy

    let presenceLift = 0
    if (presencePulseStartedAt !== undefined) {
      const pulseElapsed = now - presencePulseStartedAt
      if (pulseElapsed >= PRESENCE_PULSE_MS || pulseElapsed < 0) {
        presencePulseStartedAt = undefined
        presencePulseStrength = 0
      } else {
        const progress = pulseElapsed / PRESENCE_PULSE_MS
        presenceLift = Math.sin(progress * Math.PI) * (1 - progress * 0.35) * presencePulseStrength
      }
    }

    const gazeYawDeg = clampZeroFallback(currentNx * MAX_RIG_ROTATE_Y_DEG, -MAX_RIG_ROTATE_Y_DEG, MAX_RIG_ROTATE_Y_DEG)
    const gazePitchDeg = clampZeroFallback(-currentNy * MAX_RIG_ROTATE_X_DEG, -MAX_RIG_ROTATE_X_DEG, MAX_RIG_ROTATE_X_DEG)

    if (speechActive && targetSpeechLevel > 0.002) {
      const tau = targetSpeechLevel >= speechEnvelope ? SPEECH_ATTACK_TAU_MS : SPEECH_SILENCE_TAU_MS
      speechEnvelope = clampZeroFallback(speechEnvelope + (targetSpeechLevel - speechEnvelope) * (1 - Math.exp(-dtMs / tau)), 0, 1)
    } else if (speechStopAt !== undefined) {
      const elapsedStop = Math.max(0, now - speechStopAt)
      if (elapsedStop >= SPEECH_STOP_SETTLE_MS || speechStopFromLevel <= 0.002) {
        clearSpeechStopState()
        clearSettleTimer()
      } else {
        const remainRatio = 1 - elapsedStop / SPEECH_STOP_SETTLE_MS
        speechEnvelope = clampZeroFallback(speechStopFromLevel * remainRatio * remainRatio, 0, 1)
        if (speechEnvelope < 0.003) clearSpeechStopState()
      }
    } else if (speechEnvelope > 0) {
      speechEnvelope *= Math.exp(-dtMs / SPEECH_SILENCE_TAU_MS)
      if (speechEnvelope < 0.008) speechEnvelope = 0
    }

    const voicePulse = speechEnvelope > 0
      ? clampZeroFallback(speechEnvelope * (0.76 + 0.24 * Math.sin((now - originAt) * 0.038)), 0, 1)
      : 0

    const totalBrainDtMs = clampZeroFallback(now - lastBrainStepAt, 0, 1000)
    lastBrainStepAt = Math.max(lastBrainStepAt, now)
    let remainingBrainDt = totalBrainDtMs
    let brainNow = now - totalBrainDtMs
    let brainFrame: PetRigPoseFrame
    do {
      const stepDt = Math.min(200, remainingBrainDt)
      remainingBrainDt -= stepDt
      brainNow += stepDt
      brainFrame = brain.step({
        dtMs: stepDt,
        nowMs: brainNow,
        paused: false,
        voicePulse,
        headYawDeg: gazeYawDeg,
        headPitchDeg: gazePitchDeg,
        translateXPx: 0,
        translateYPx: 0,
        scaleX: 1,
        scaleY: 1,
      })
    } while (remainingBrainDt > 0.001)

    const breathAmp = breathingHz > 0 ? 0.9 + brainFrame.arousal * 0.35 : 0
    const breathValue = breathingHz > 0 ? brainFrame.breath : 0
    const breathingOffsetPx = breathingHz > 0 ? -breathValue * 1.65 * breathAmp : 0
    const scaleX = (1 - breathValue * 0.004 * breathAmp - 0.008 * presenceLift) * (1 - 0.018 * voicePulse)
    const scaleY = (1 + breathValue * 0.008 * breathAmp + 0.018 * presenceLift) * (1 + 0.048 * voicePulse)
    const translateXPx = currentNx * PARALLAX_X_PX + (breathingHz > 0 ? brainFrame.bodyAngleX * 0.45 : 0)
    const translateYPx = currentNy * PARALLAX_Y_PX + breathingOffsetPx - VOICE_LIFT_PX * voicePulse - 2.6 * presenceLift

    const transform = [
      `translate3d(${translateXPx.toFixed(2)}px, ${translateYPx.toFixed(2)}px, 0px)`,
      `scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`,
    ].join(' ')

    element.style.setProperty('--pet-rig-transform', transform)
    element.style.setProperty('--pet-voice-pulse', voicePulse.toFixed(4))
    element.style.transform = transform
    if (voicePulse > 0) element.dataset.rigSpeaking = 'true'
    else element.removeAttribute('data-rig-speaking')
    if (listening) element.dataset.rigListening = 'true'
    else element.removeAttribute('data-rig-listening')

    latestPoseFrame = {
      ...brainFrame,
      translateXPx: round4(translateXPx),
      translateYPx: round4(translateYPx),
      scaleX: round4(scaleX),
      scaleY: round4(scaleY),
    }
    element.dataset.rigPosture = latestPoseFrame.posture
    activeDriver?.applyPose(latestPoseFrame)

    currentSnapshot = {
      paused: false,
      rotateXDeg: 0,
      rotateYDeg: 0,
      translateXPx: roundN(translateXPx, 100),
      translateYPx: roundN(translateYPx, 100),
      scaleX: round4(scaleX),
      scaleY: round4(scaleY),
      voicePulse: round4(voicePulse),
      breathingOffsetPx: roundN(breathingOffsetPx, 1000),
      transform,
    }
  }

  const isHighRateActive = (): boolean =>
    speechActive || speechEnvelope > 0 || speechStopAt !== undefined || presencePulseStartedAt !== undefined
    || Math.abs(targetNx - currentNx) > 0.002 || Math.abs(targetNy - currentNy) > 0.002

  const runIdleTick = (): void => {
    idleTimer = undefined
    if (isPaused()) {
      resetToZero()
      return
    }
    advanceAt(clock())
    scheduleNextTick()
  }

  const scheduleNextTick = (): void => {
    if (isPaused()) return
    if (isHighRateActive()) {
      clearIdleTimer()
      if (rafId === undefined) rafId = view.requestAnimationFrame(step)
      return
    }
    if (breathingHz <= 0 && activeDriver === null) return
    if (rafId === undefined && idleTimer === undefined) {
      idleTimer = setTimeout(runIdleTick, IDLE_BREATHING_INTERVAL_MS)
    }
  }

  const step = (_frameTime: number): void => {
    rafId = undefined
    if (isPaused()) {
      resetToZero()
      return
    }
    const now = clock()
    if (isZeroed || isHighRateActive() || now - lastStepAt >= IDLE_FRAME_MIN_INTERVAL_MS || now < lastStepAt) advanceAt(now)
    scheduleNextTick()
  }

  const ensureLoop = (immediateFrame = true): void => {
    if (isPaused()) {
      resetToZero()
      return
    }
    if (rafId !== undefined) return
    const wakingFromIdle = idleTimer !== undefined
    if (wakingFromIdle) {
      if (!immediateFrame && !isHighRateActive()) return
      clearIdleTimer()
    }
    if (isZeroed) {
      lastStepAt = clock()
      lastBrainStepAt = lastStepAt
    } else if (wakingFromIdle) {
      const now = clock()
      if (isHighRateActive()) lastStepAt = now
      if (now - lastBrainStepAt > IDLE_BREATHING_INTERVAL_MS) lastBrainStepAt = now
    }
    if (immediateFrame || isHighRateActive()) {
      rafId = view.requestAnimationFrame(step)
    } else {
      scheduleNextTick()
    }
  }

  const onReducedMotionChange = (): void => {
    if (isPaused()) resetToZero()
    else ensureLoop()
  }
  const mediaQuery = typeof view.matchMedia === 'function' ? view.matchMedia('(prefers-reduced-motion: reduce)') : null
  mediaQuery?.addEventListener('change', onReducedMotionChange)

  resetToZero()

  return {
    element,

    setCursorTarget(nx, ny) {
      if (isPaused()) return
      isZeroed = false
      targetNx = clampZeroFallback(nx, -1, 1)
      targetNy = clampZeroFallback(ny, -1, 1)
      brain.setCursorTarget(targetNx, targetNy)
      ensureLoop()
    },

    pulsePresence(strength = 1) {
      if (isPaused() || breathingHz <= 0) return
      isZeroed = false
      presencePulseStartedAt = clock()
      presencePulseStrength = clampZeroFallback(strength, 0.2, 1.2)
      ensureLoop()
    },

    setListening(active) {
      if (listening === active) return
      listening = active
      brain.setContext({ listening: active })
      if (isPaused()) {
        resetToZero()
      } else {
        advanceAt(clock())
        ensureLoop(false)
      }
    },

    setSpeechLevel(level, active) {
      if (isPaused()) {
        brain.setContext({ speaking: false })
        resetToZero()
        return
      }
      isZeroed = false
      const now = clock()
      const clamped = active ? clampZeroFallback(level, 0, 1) : 0
      if (!active || clamped <= 0.002) {
        brain.setContext({ speaking: false })
        if (speechActive || speechEnvelope > 0.002) {
          if (speechStopAt === undefined) {
            speechStopAt = now
            speechStopFromLevel = speechEnvelope
          }
          if (speechSettleTimer === undefined) {
            speechSettleTimer = setTimeout(() => {
              speechSettleTimer = undefined
              if (!isPaused()) advanceAt(clock())
            }, SPEECH_STOP_SETTLE_MS + 2)
          }
        } else {
          clearSpeechStopState()
        }
        speechActive = false
        targetSpeechLevel = 0
      } else {
        clearSettleTimer()
        speechActive = true
        targetSpeechLevel = clamped
        speechStopAt = undefined
        speechStopFromLevel = 0
        brain.setContext({ speaking: true })
      }
      ensureLoop()
    },

    setState(patch) {
      const prevSleeping = sleeping, prevSulking = sulking
      if (patch.sleeping !== undefined) sleeping = patch.sleeping
      if (patch.sulking !== undefined) sulking = patch.sulking
      if (patch.dragging !== undefined) dragging = patch.dragging
      if (patch.hidden !== undefined) hidden = patch.hidden
      if (patch.panicHidden !== undefined) panicHidden = patch.panicHidden
      if (sleeping !== prevSleeping || sulking !== prevSulking) isZeroed = false
      brain.setContext(pickDefined({ sleeping: patch.sleeping, sulking: patch.sulking }))
      if (isPaused()) resetToZero()
      else ensureLoop()
    },

    setBehaviorContext(patch) {
      brain.setContext(patch)
      if (!isPaused()) ensureLoop()
    },

    poseFrame: () => latestPoseFrame,

    attachDriver(driver) {
      if (activeDriver === driver) return
      activeDriver?.dispose?.()
      activeDriver = driver
      if (driver !== null) {
        driver.applyPose(latestPoseFrame)
        if (!isPaused()) ensureLoop(false)
      }
    },

    snapshot: () => currentSnapshot,

    dispose() {
      if (disposed) return
      disposed = true
      mediaQuery?.removeEventListener('change', onReducedMotionChange)
      resetToZero()
      activeDriver?.dispose?.()
      activeDriver = null
    },
  }
}
