/**
 * 桌宠 2.5D 活体微表现阻尼引擎（PetLivingRig）。
 * 纯浏览器 DOM + requestAnimationFrame 实现：
 * 1. 60fps 阻尼视线与微倾追随（perspective(680px) rotateY <= 6deg, rotateX in [-4deg, 4deg]）；
 * 2. 待机静息低频有机呼吸律动（睡眠 / 赌气 / 拖拽 / hidden / panicHidden / prefersReducedMotion 立即归零暂停）；
 * 3. 真实语音 RMS [0..1] 口型与缩放微脉冲（停止说话后 <50ms 内平滑收敛至精确零，零残留抖动）。
 * 仅作用于独立包裹层（.pet-rig）与 CSS 变量，绝不覆盖外层锚点位移、内层朝向镜像或落地挤压动画。
 */

import type { PetAvatarDriver, PetRigPoseFrame } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetBehaviorBrain, type PetBehaviorContext } from './pet-behavior-brain.ts'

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
  /** 切换语音倾听微前倾姿态；暂停态下自动归零。 */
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
const IDLE_GLANCE_MAX_YAW_DEG = 1.35
const IDLE_GLANCE_MAX_PITCH_DEG = 0.65

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(min, Math.min(max, value))
}

function isReducedMotionPreferred(view: Window): boolean {
  return typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches
}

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
  let idleAutonomyBlend = 0

  const originAt = clock()
  let lastStepAt = originAt
  let lastBrainStepAt = originAt
  let rafId: number | undefined
  let speechSettleTimer: ReturnType<typeof setTimeout> | undefined
  const brain = createPetBehaviorBrain({ breathingHz })
  let activeDriver: PetAvatarDriver | null = null
  let latestPoseFrame: PetRigPoseFrame = brain.snapshot()

  let currentSnapshot: PetLivingRigSnapshot = {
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

  const isPaused = (): boolean =>
    disposed
    || sleeping
    || sulking
    || dragging
    || hidden
    || panicHidden
    || doc.hidden
    || isReducedMotionPreferred(view)

  const cancelFrame = (): void => {
    if (rafId !== undefined) {
      view.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (speechSettleTimer !== undefined) {
      clearTimeout(speechSettleTimer)
      speechSettleTimer = undefined
    }
  }

  const resetToZero = (): void => {
    cancelFrame()
    currentNx = 0
    currentNy = 0
    targetNx = 0
    targetNy = 0
    speechActive = false
    targetSpeechLevel = 0
    speechEnvelope = 0
    speechStopAt = undefined
    speechStopFromLevel = 0
    presencePulseStartedAt = undefined
    presencePulseStrength = 0
    idleAutonomyBlend = 0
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
    delete element.dataset.rigSpeaking
    delete element.dataset.rigListening
    delete element.dataset.rigPosture
    currentSnapshot = {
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
  }

  const advanceAt = (now: number): void => {
    if (isPaused()) {
      resetToZero()
      return
    }
    const rawDt = now - lastStepAt
    const dtMs = rawDt > 0 ? Math.min(64, rawDt) : 16.67
    lastStepAt = Math.max(lastStepAt, now)

    // 1. 阻尼插值计算视线偏移，叠加静止待机时的轻量自主微张望与迎眸微扬
    const gazeAlpha = 1 - Math.exp(-dtMs / gazeTauMs)
    currentNx += (targetNx - currentNx) * gazeAlpha
    currentNy += (targetNy - currentNy) * gazeAlpha
    if (Math.abs(targetNx - currentNx) < 0.0008) currentNx = targetNx
    if (Math.abs(targetNy - currentNy) < 0.0008) currentNy = targetNy

    const elapsedSec = Math.max(0, (now - originAt) / 1000)
    const neutralCursor = targetNx === 0 && targetNy === 0
    const idleAutonomyTarget = breathingHz > 0 && neutralCursor && !listening && !speechActive ? 1 : 0
    const idleBlendAlpha = 1 - Math.exp(-dtMs / 180)
    idleAutonomyBlend += (idleAutonomyTarget - idleAutonomyBlend) * idleBlendAlpha
    if (Math.abs(idleAutonomyTarget - idleAutonomyBlend) < 0.002) idleAutonomyBlend = idleAutonomyTarget
    const idleYawDeg = idleAutonomyBlend > 0
      ? (Math.sin(elapsedSec * 0.42) * 0.65 + Math.sin(elapsedSec * 0.19 + 1.4) * 0.35) * IDLE_GLANCE_MAX_YAW_DEG * idleAutonomyBlend
      : 0
    const idlePitchDeg = idleAutonomyBlend > 0
      ? Math.sin(elapsedSec * 0.31 + 0.7) * IDLE_GLANCE_MAX_PITCH_DEG * idleAutonomyBlend
      : 0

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

    const listenBiasX = listening ? -1.8 : 0
    const presenceBiasX = -1.1 * presenceLift
    const rotateYDeg = clamp(currentNx * MAX_RIG_ROTATE_Y_DEG + idleYawDeg, -MAX_RIG_ROTATE_Y_DEG, MAX_RIG_ROTATE_Y_DEG)
    const rotateXDeg = clamp(
      -currentNy * MAX_RIG_ROTATE_X_DEG + listenBiasX + idlePitchDeg + presenceBiasX,
      -MAX_RIG_ROTATE_X_DEG,
      MAX_RIG_ROTATE_X_DEG,
    )

    // 2. 真实语音 RMS 包络与 <50ms 快速收敛
    if (speechActive && targetSpeechLevel > 0.002) {
      const tau = targetSpeechLevel >= speechEnvelope ? SPEECH_ATTACK_TAU_MS : SPEECH_SILENCE_TAU_MS
      const envAlpha = 1 - Math.exp(-dtMs / tau)
      speechEnvelope = clamp(speechEnvelope + (targetSpeechLevel - speechEnvelope) * envAlpha, 0, 1)
    } else if (speechStopAt !== undefined) {
      const elapsedStop = Math.max(0, now - speechStopAt)
      if (elapsedStop >= SPEECH_STOP_SETTLE_MS || speechStopFromLevel <= 0.002) {
        speechEnvelope = 0
        speechStopAt = undefined
        speechStopFromLevel = 0
        if (speechSettleTimer !== undefined) {
          clearTimeout(speechSettleTimer)
          speechSettleTimer = undefined
        }
      } else {
        const remainRatio = 1 - elapsedStop / SPEECH_STOP_SETTLE_MS
        speechEnvelope = clamp(speechStopFromLevel * remainRatio * remainRatio, 0, 1)
        if (speechEnvelope < 0.003) {
          speechEnvelope = 0
          speechStopAt = undefined
          speechStopFromLevel = 0
        }
      }
    } else if (speechEnvelope > 0) {
      const envAlpha = 1 - Math.exp(-dtMs / SPEECH_SILENCE_TAU_MS)
      speechEnvelope = speechEnvelope * (1 - envAlpha)
      if (speechEnvelope < 0.008) speechEnvelope = 0
    }

    // 音节微律动：仅在包络 > 0 时调制，包络归零后 100% 静息无抖动
    const syllablePhase = (now - originAt) * 0.038
    const syllableMod = speechEnvelope > 0 ? 0.76 + 0.24 * Math.sin(syllablePhase) : 0
    const voicePulse = speechEnvelope > 0 ? clamp(speechEnvelope * syllableMod, 0, 1) : 0

    // 3. 先步进 4 层行为大脑获取呼吸波形、情绪唤醒度与姿态偏转，再合成 2.5D 壳层变换
    const totalBrainDtMs = clamp(now - lastBrainStepAt, 0, 1000)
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
        headYawDeg: rotateYDeg,
        headPitchDeg: rotateXDeg,
        translateXPx: 0,
        translateYPx: 0,
        scaleX: 1,
        scaleY: 1,
      })
    } while (remainingBrainDt > 0.001)

    const breathAmp = breathingHz > 0 ? 0.9 + brainFrame.arousal * 0.35 : 0
    const breathValue = breathingHz > 0 ? brainFrame.breath : 0
    const breathingOffsetPx = breathingHz > 0 ? -breathValue * 1.65 * breathAmp : 0
    const breathScaleX = 1 - breathValue * 0.004 * breathAmp - 0.008 * presenceLift
    const breathScaleY = 1 + breathValue * 0.008 * breathAmp + 0.018 * presenceLift

    const voiceScaleX = 1 - 0.018 * voicePulse
    const voiceScaleY = 1 + 0.048 * voicePulse
    const scaleX = breathScaleX * voiceScaleX
    const scaleY = breathScaleY * voiceScaleY

    const tiltZDeg = clamp(brainFrame.headAngleZ * 0.45, -4.5, 4.5)
    const swayXPx = breathingHz > 0 ? brainFrame.bodyAngleX * 0.45 : 0
    const translateXPx = currentNx * PARALLAX_X_PX + swayXPx
    const translateYPx = currentNy * PARALLAX_Y_PX + breathingOffsetPx - VOICE_LIFT_PX * voicePulse - 2.6 * presenceLift

    const transform = [
      'perspective(680px)',
      `rotateY(${rotateYDeg.toFixed(3)}deg)`,
      `rotateX(${rotateXDeg.toFixed(3)}deg)`,
      `rotateZ(${tiltZDeg.toFixed(3)}deg)`,
      `translate3d(${translateXPx.toFixed(2)}px, ${translateYPx.toFixed(2)}px, 0px)`,
      `scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`,
    ].join(' ')

    element.style.setProperty('--pet-rig-transform', transform)
    element.style.setProperty('--pet-voice-pulse', voicePulse.toFixed(4))
    element.style.transform = transform
    if (voicePulse > 0) element.dataset.rigSpeaking = 'true'
    else delete element.dataset.rigSpeaking
    if (listening) element.dataset.rigListening = 'true'
    else delete element.dataset.rigListening

    latestPoseFrame = {
      ...brainFrame,
      translateXPx: Math.round(translateXPx * 10_000) / 10_000,
      translateYPx: Math.round(translateYPx * 10_000) / 10_000,
      scaleX: Math.round(scaleX * 10_000) / 10_000,
      scaleY: Math.round(scaleY * 10_000) / 10_000,
    }
    element.dataset.rigPosture = latestPoseFrame.posture
    activeDriver?.applyPose(latestPoseFrame)

    currentSnapshot = {
      paused: false,
      rotateXDeg: Math.round(rotateXDeg * 1000) / 1000,
      rotateYDeg: Math.round(rotateYDeg * 1000) / 1000,
      translateXPx: Math.round(translateXPx * 100) / 100,
      translateYPx: Math.round(translateYPx * 100) / 100,
      scaleX: Math.round(scaleX * 10_000) / 10_000,
      scaleY: Math.round(scaleY * 10_000) / 10_000,
      voicePulse: Math.round(voicePulse * 10_000) / 10_000,
      breathingOffsetPx: Math.round(breathingOffsetPx * 1000) / 1000,
      transform,
    }
  }

  const isHighRateActive = (): boolean =>
    speechActive
    || speechEnvelope > 0
    || speechStopAt !== undefined
    || presencePulseStartedAt !== undefined
    || Math.abs(targetNx - currentNx) > 0.002
    || Math.abs(targetNy - currentNy) > 0.002

  const IDLE_FRAME_MIN_INTERVAL_MS = 50

  const step = (_frameTime: number): void => {
    rafId = undefined
    if (isPaused()) {
      resetToZero()
      return
    }
    const now = clock()
    if (isHighRateActive() || now - lastStepAt >= IDLE_FRAME_MIN_INTERVAL_MS || now < lastStepAt) {
      advanceAt(now)
    }
    if (!isPaused()) {
      rafId = view.requestAnimationFrame(step)
    }
  }

  const ensureLoop = (): void => {
    if (isPaused()) {
      resetToZero()
      return
    }
    if (rafId === undefined) {
      lastStepAt = clock()
      lastBrainStepAt = lastStepAt
      rafId = view.requestAnimationFrame(step)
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
      targetNx = clamp(nx, -1, 1)
      targetNy = clamp(ny, -1, 1)
      brain.setCursorTarget(targetNx, targetNy)
      ensureLoop()
    },

    pulsePresence(strength = 1) {
      if (isPaused() || breathingHz <= 0) return
      presencePulseStartedAt = clock()
      presencePulseStrength = clamp(strength, 0.2, 1.2)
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
        ensureLoop()
      }
    },

    setSpeechLevel(level, active) {
      if (isPaused()) {
        brain.setContext({ speaking: false })
        resetToZero()
        return
      }
      const now = clock()
      const clamped = active ? clamp(level, 0, 1) : 0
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
          speechEnvelope = 0
          speechStopAt = undefined
          speechStopFromLevel = 0
        }
        speechActive = false
        targetSpeechLevel = 0
      } else {
        if (speechSettleTimer !== undefined) {
          clearTimeout(speechSettleTimer)
          speechSettleTimer = undefined
        }
        speechActive = true
        targetSpeechLevel = clamped
        speechStopAt = undefined
        speechStopFromLevel = 0
        brain.setContext({ speaking: true })
      }
      ensureLoop()
    },

    setState(patch) {
      if (patch.sleeping !== undefined) sleeping = patch.sleeping
      if (patch.sulking !== undefined) sulking = patch.sulking
      if (patch.dragging !== undefined) dragging = patch.dragging
      if (patch.hidden !== undefined) hidden = patch.hidden
      if (patch.panicHidden !== undefined) panicHidden = patch.panicHidden
      brain.setContext({
        ...(patch.sleeping !== undefined ? { sleeping: patch.sleeping } : {}),
        ...(patch.sulking !== undefined ? { sulking: patch.sulking } : {}),
      })
      if (isPaused()) {
        resetToZero()
      } else {
        ensureLoop()
      }
    },

    setBehaviorContext(patch) {
      brain.setContext(patch)
      if (!isPaused()) ensureLoop()
    },

    poseFrame() {
      return latestPoseFrame
    },

    attachDriver(driver) {
      if (activeDriver === driver) return
      activeDriver?.dispose?.()
      activeDriver = driver
      if (driver !== null) {
        driver.applyPose(latestPoseFrame)
      }
    },

    snapshot() {
      return currentSnapshot
    },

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
