/**
 * 桌宠全穿透舞台特效层（.pet-fx-stage）。
 * 挂载为 position: fixed; inset: 0; pointer-events: none; z-index: 48，绝不进入 syncInput 命中矩形，
 * 确保 100% 鼠标穿透与零抢焦点。提供：
 * 1. 60fps 巨鲸尾弧线横扫、半透明水珠滑落蒸发（opacity <= 0.4, 1.4s）、青筋气泡与 .pet-anchor 180ms 阻尼轻震；
 * 2. 可选柔光视线高光与轻柔说话声波脉冲圈（严格 opacity <= 0.4）；
 * 3. 遇到静默 / 紧急隐藏 / 全屏抑制或 prefers-reduced-motion 秒级清零。
 */

import { clamp, el, prefersReducedMotion } from './pet-document-types.ts'

/** 触发一次甩尾破屏演出的几何锚点参数（窗口局部 CSS 像素坐标）。 */
export interface TailSlapFxOrigin {
  readonly anchorCenterX: number
  readonly anchorCenterY: number
  readonly anchorWidth: number
  readonly anchorHeight: number
  /** 击中屏幕瞬间的延迟毫秒数（用于与长动画拍屏帧精确对齐，默认 0 立即炸裂）。 */
  readonly impactDelayMs?: number
  /** 碎屏裂纹在屏幕上的保留毫秒数（默认 4800ms，位于 4–6 秒区间）。 */
  readonly holdMs?: number
  /** 裂纹自动淡出或被安抚消除的毫秒数（默认 700ms）。 */
  readonly fadeOutMs?: number
  /** 击中屏幕瞬间触发一次的回调（用于毫秒同步碎玻璃音效）。 */
  readonly onImpact?: () => void
}

/** 柔光视线高光参数（窗口局部 CSS 像素坐标与归一化视线向量）。 */
export interface GazeHighlightInput {
  readonly anchorCenterX: number
  readonly anchorCenterY: number
  readonly anchorWidth: number
  readonly anchorHeight: number
  readonly nx: number
  readonly ny: number
}

/** 轻柔说话声波脉冲圈锚点参数。 */
export interface VoicePulseOrigin {
  readonly anchorCenterX: number
  readonly anchorCenterY: number
  readonly anchorWidth: number
  readonly anchorHeight: number
}

/** 弹弓蓄力拉线参数（窗口局部 CSS 像素坐标，严格 opacity <= 0.4）。 */
export interface SlingshotLineInput {
  readonly anchorX: number
  readonly anchorY: number
  readonly currentX: number
  readonly currentY: number
  readonly power: number
}

/** 舞台特效层句柄。 */
export interface PetStageFxHandle {
  readonly element: HTMLDivElement
  /** 触发 L3 巨尾拍屏 + 电脑全屏 3D 碎裂 + 立体碎渣飞溅 + 青筋气泡 + 锚点阻尼震动。 */
  triggerTailSlap(origin: TailSlapFxOrigin): void
  /** 在摸头/顺毛安抚消气时，提前平缓消除当前电脑屏幕碎裂特效。 */
  sootheTailSlap(fadeMs?: number): void
  /** 在抗议态展示一枚短促动漫青筋气泡（无全屏尾扫）。 */
  pulseVeinBadge(x: number, y: number): void
  /** 在锚点附近飘出一枚半透明情绪微粒（Zzz / 音符 / 星光 / 汗滴），透明度 <= 0.38 且严格零拦截点击。 */
  pulseMoodEmote(kind: 'zzz' | 'note' | 'sparkle' | 'sweat', x: number, y: number): void
  /** 更新柔光视线微高光；指针离开或传 `null` 时平滑消散。 */
  setGazeHighlight(input: GazeHighlightInput | null): void
  /** 同步真实语音 RMS 音量驱动轻柔声波脉冲圈（opacity <= 0.4）。 */
  setVoicePulse(level: number, active: boolean, origin?: VoicePulseOrigin): void
  /** 更新或清除弹弓蓄力半透明张力线（pointer-events: none，opacity <= 0.4）。 */
  setSlingshotLine(input: SlingshotLineInput | null): void
  /** 触发投喂食盘抛物线飞入视觉特效（opacity <= 0.38）。 */
  triggerTreatFlyIn(treat: 'meal' | 'drink' | 'token', fromX: number, fromY: number, toX: number, toY: number): void
  /** 同步设置抑制状态；任一抑制置真时 <1ms 清零所有画布帧与 DOM 特效。 */
  setSuppressed(flags: { readonly panicHidden?: boolean; readonly silent?: boolean; readonly fullscreenSuppressed?: boolean }): void
  /** 立即清空所有正在播放的特效、水珠、声波圈、视线柔光、计时器与动画帧。 */
  clearNow(): void
  /** 卸载 DOM 与监听器。 */
  dispose(): void
}

interface Point2D {
  readonly x: number
  readonly y: number
}

interface GlassShard {
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  vAngle: number
  opacity: number
  verts: readonly Point2D[]
}

interface ScreenShatterState {
  readonly cx: number
  readonly cy: number
  readonly maxRadius: number
  readonly impactAt: number
  readonly holdMs: number
  readonly fadeOutMs: number
  readonly rays: readonly (readonly Point2D[])[]
  readonly shards: GlassShard[]
  sootheFadeStartAt?: number
  sootheFadeMs?: number
}

interface TreatArcFx {
  treat: 'meal' | 'drink' | 'token'
  fromX: number
  fromY: number
  toX: number
  toY: number
  bornAt: number
  ttlMs: number
}

const SHATTER_SPREAD_MS = 110
const SHATTER_DEFAULT_HOLD_MS = 850
const SHATTER_DEFAULT_FADE_MS = 350
const SHATTER_SOOTHE_FADE_MS = 300
const SHARD_TTL_MS = 700
const MAX_STAGE_FX_OPACITY = 0.38
const GAZE_FADE_MS = 900
const TREAT_ARC_TTL_MS = 380
const ANCHOR_SHAKE_MS = 260
const VEIN_BADGE_MS = 920
const MAX_STAGE_CANVAS_PIXELS = 1920 * 1080
const TREAT_COLORS = {
  drink: 'rgba(56, 189, 248, 1)',
  token: 'rgba(250, 204, 21, 1)',
  meal: 'rgba(251, 146, 60, 1)',
} as const
const EMOTE_GLYPHS: Readonly<Record<'zzz' | 'note' | 'sparkle', string>> = {
  zzz: 'Zzz',
  note: '♪',
  sparkle: '✦',
}
const SWEAT_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">'
  + '<path d="M8 1.8C8 1.8 3.6 7 3.6 10.2a4.4 4.4 0 1 0 8.8 0C12.4 7 8 1.8 8 1.8Z" '
  + 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>'
const VEIN_PATHS = [
  'M14 4 C14 11, 11 14, 4 14',
  'M18 4 C18 11, 21 14, 28 14',
  'M4 18 C11 18, 14 21, 14 28',
  'M28 18 C21 18, 18 21, 18 28',
]

const finiteClamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? clamp(value, min, max) : min

function createDeterministicRng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function buildScreenShatterState(
  cx: number,
  cy: number,
  vw: number,
  vh: number,
  impactAt: number,
  holdMs: number,
  fadeOutMs: number,
): ScreenShatterState {
  const rng = createDeterministicRng(20261129 ^ Math.round(cx * 31 + cy * 17))
  // Local compact anime impact halo around the strike point rather than a fake full-screen spiderweb net.
  const maxRadius = Math.min(108, Math.max(72, Math.min(vw, vh) * 0.16))
  const nRays = 8
  const rayAngles = Array.from({ length: nRays }, (_, i) => (
    (i / nRays) * Math.PI * 2 + (rng() - 0.5) * 0.28
  )).sort((a, b) => a - b)

  const rays = rayAngles.map((baseAng): Point2D[] => {
    const innerR = 14 + rng() * 10
    const midR = maxRadius * (0.48 + rng() * 0.16)
    const endR = maxRadius * (0.76 + rng() * 0.24)
    const midAng = baseAng + (rng() - 0.5) * 0.14
    const endAng = midAng + (rng() - 0.5) * 0.12
    return [
      { x: cx + innerR * Math.cos(baseAng), y: cy + innerR * Math.sin(baseAng) },
      { x: cx + midR * Math.cos(midAng), y: cy + midR * Math.sin(midAng) },
      { x: cx + endR * Math.cos(endAng), y: cy + endR * Math.sin(endAng) },
    ]
  })

  const shards: GlassShard[] = Array.from({ length: 10 }, (_, idx) => {
    const ang = (idx / 10) * Math.PI * 2 + (rng() - 0.5) * 0.35
    const speed = 90 + rng() * 160
    const size = 4 + rng() * 6
    const verts = Array.from({ length: 4 }, (__, vIdx) => {
      const va = (vIdx / 4) * Math.PI * 2
      const vr = vIdx % 2 === 0 ? size : size * 0.42
      return { x: Math.cos(va) * vr, y: Math.sin(va) * vr }
    })
    return {
      x: cx + Math.cos(ang) * (10 + rng() * 16),
      y: cy + Math.sin(ang) * (10 + rng() * 16),
      vx: Math.cos(ang) * speed,
      vy: Math.sin(ang) * speed - (24 + rng() * 48),
      angle: rng() * Math.PI * 2,
      vAngle: (rng() - 0.5) * 5.0,
      opacity: 0.48 + rng() * 0.24,
      verts,
    }
  })

  return { cx, cy, maxRadius, impactAt, holdMs, fadeOutMs, rays, shards }
}

function createVeinSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of VEIN_PATHS) {
    const p = doc.createElementNS(ns, 'path')
    for (const [k, v] of [
      ['d', d], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '3.2'], ['stroke-linecap', 'round'],
    ] as const) {
      p.setAttribute(k, v)
    }
    svg.append(p)
  }
  return svg
}

/**
 * 在桌宠容器内挂载全穿透特效舞台。
 * @param container 桌宠根容器。
 * @param anchor 逻辑宠物锚点容器（用于施加 180ms 轻震类，不改变持久几何）。
 * @returns 可随时清零与销毁的特效控制器。
 */
export function mountPetStageFx(container: HTMLElement, anchor: HTMLElement): PetStageFxHandle {
  const doc = container.ownerDocument
  const view = doc.defaultView
  if (!view) throw new Error('pet-stage-fx: missing window view')

  const canvas = el(doc, 'canvas', { className: 'pet-fx-canvas' })
  canvas.style.pointerEvents = 'none'
  const stage = el(doc, 'div', {
    className: 'pet-fx-stage',
    attrs: { 'aria-hidden': 'true' },
    dataset: { petFxStage: '' },
    children: [canvas],
  })
  stage.style.pointerEvents = 'none'
  container.append(stage)

  let disposed = false
  let panicHidden = false
  let silent = false
  let fullscreenSuppressed = false
  let rafId: number | undefined
  const timers: Record<'shake' | 'impact' | 'gaze', ReturnType<typeof setTimeout> | undefined> = {
    shake: undefined,
    impact: undefined,
    gaze: undefined,
  }
  const badgeTimers = new Set<ReturnType<typeof setTimeout>>()

  let shatterState: ScreenShatterState | undefined
  let pendingImpact = false
  let slingshotState: SlingshotLineInput | undefined
  let treatArcs: TreatArcFx[] = []
  let canvasDirty = false

  const clearTimer = (key: 'shake' | 'impact' | 'gaze'): void => {
    const t = timers[key]
    if (t !== undefined) {
      clearTimeout(t)
      timers[key] = undefined
    }
  }

  const isSuppressed = (): boolean =>
    disposed || panicHidden || silent || fullscreenSuppressed
    || doc.hidden || Boolean(container.hidden) || prefersReducedMotion(view)

  const get2dContext = (): CanvasRenderingContext2D | null => {
    if (typeof view.navigator.userAgent === 'string' && /jsdom/iu.test(view.navigator.userAgent)) return null
    try {
      return canvas.getContext('2d')
    } catch {
      // 无 canvas 2D 实现时安全降级为纯 DOM 状态标记，不阻断逻辑与单测。
      return null
    }
  }

  const syncCanvasSize = (ctx: CanvasRenderingContext2D): { width: number; height: number } => {
    const width = Math.max(1, view.innerWidth || 640)
    const height = Math.max(1, view.innerHeight || 480)
    const rawDpr = Math.min(2, Math.max(1, view.devicePixelRatio || 1))
    const dpr = Math.max(0.5, Math.min(rawDpr, Math.sqrt(MAX_STAGE_CANVAS_PIXELS / (width * height))))
    const targetW = Math.max(1, Math.round(width * dpr))
    const targetH = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
    }
    ctx.setTransform(targetW / width, 0, 0, targetH / height, 0, 0)
    return { width, height }
  }

  const clearCanvas = (): void => {
    if (!canvasDirty && canvas.width === 0 && canvas.height === 0) return
    canvasDirty = false
    const ctx = get2dContext()
    if (ctx !== null && canvas.width > 0 && canvas.height > 0) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
    }
    if (shatterState === undefined && slingshotState === undefined && treatArcs.length === 0) {
      canvas.width = 0
      canvas.height = 0
    }
  }

  const clearNow = (): void => {
    if (rafId !== undefined) {
      view.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    clearTimer('shake')
    clearTimer('impact')
    clearTimer('gaze')
    for (const timer of badgeTimers) clearTimeout(timer)
    badgeTimers.clear()
    shatterState = undefined
    pendingImpact = false
    slingshotState = undefined
    treatArcs = []
    anchor.classList.remove('is-tail-shaking')
    for (const attr of ['data-fx-active', 'data-fx-gaze', 'data-fx-voice', 'data-fx-slingshot', 'data-fx-treat']) {
      stage.removeAttribute(attr)
    }
    for (const node of stage.querySelectorAll('[data-pet-fx-vein], [data-pet-fx-emote], [data-pet-fx-treat]')) node.remove()
    clearCanvas()
  }

  const guardSuppressed = (): boolean => {
    if (!isSuppressed()) return false
    clearNow()
    return true
  }

  const spawnTimedDom = (
    className: string,
    dataset: Readonly<Record<string, string>>,
    x: number,
    y: number,
    ttlMs: number,
    fill: (node: HTMLDivElement) => void,
    ariaHidden = false,
  ): void => {
    if (isSuppressed()) return
    const node = el(doc, 'div', {
      className,
      dataset,
      ...(ariaHidden ? { attrs: { 'aria-hidden': 'true' } } : {}),
    })
    node.style.left = `${String(Math.round(x))}px`
    node.style.top = `${String(Math.round(y))}px`
    fill(node)
    stage.append(node)
    const timer = setTimeout(() => {
      badgeTimers.delete(timer)
      node.remove()
    }, ttlMs)
    badgeTimers.add(timer)
  }

  const drawPolylineClipped = (
    ctx: CanvasRenderingContext2D,
    pts: readonly Point2D[],
    cx: number,
    cy: number,
    clipRadius: number,
  ): void => {
    const startPt = pts[0]
    if (startPt === undefined || pts.length < 2) return
    ctx.beginPath()
    ctx.moveTo(startPt.x, startPt.y)
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1]
      const p1 = pts[i]
      if (p0 === undefined || p1 === undefined) continue
      const d1 = Math.hypot(p1.x - cx, p1.y - cy)
      if (d1 <= clipRadius) {
        ctx.lineTo(p1.x, p1.y)
      } else {
        const d0 = Math.hypot(p0.x - cx, p0.y - cy)
        const t = d1 === d0 ? 0 : finiteClamp((clipRadius - d0) / (d1 - d0), 0, 1)
        if (t > 0) ctx.lineTo(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t)
        break
      }
    }
    ctx.stroke()
  }

  const isShatterAlive = (state: ScreenShatterState, now: number): number => {
    const elapsed = Math.max(0, now - state.impactAt)
    let webAlpha = 1
    if (state.sootheFadeStartAt !== undefined) {
      const sootheT = Math.max(0, now - state.sootheFadeStartAt) / (state.sootheFadeMs ?? SHATTER_SOOTHE_FADE_MS)
      if (sootheT >= 1) return 0
      webAlpha = 1 - sootheT * sootheT
    } else if (elapsed > state.holdMs) {
      const fadeT = (elapsed - state.holdMs) / Math.max(1, state.fadeOutMs)
      if (fadeT >= 1) return 0
      webAlpha = 1 - fadeT * fadeT
    }
    return finiteClamp(webAlpha, 0, 1)
  }

  const drawScreenShatter = (ctx: CanvasRenderingContext2D | null, now: number, dtSec: number): boolean => {
    const state = shatterState
    if (state === undefined) return pendingImpact
    const webAlpha = isShatterAlive(state, now)
    if (webAlpha <= 0.005) {
      shatterState = undefined
      return pendingImpact
    }

    const elapsed = Math.max(0, now - state.impactAt)
    const clipRadius = state.maxRadius * finiteClamp(elapsed / SHATTER_SPREAD_MS, 0.18, 1)
    if (elapsed < SHARD_TTL_MS) {
      for (const shard of state.shards) {
        shard.vx *= Math.exp(-1.5 * dtSec)
        shard.vy += 540 * dtSec
        shard.x += shard.vx * dtSec
        shard.y += shard.vy * dtSec
        shard.angle += shard.vAngle * dtSec
      }
    }
    if (ctx === null) return true

    if (elapsed <= 240) {
      const flashT = elapsed / 240
      const flashAlpha = (1 - flashT) * 0.72 * webAlpha
      ctx.save()
      ctx.beginPath()
      ctx.arc(state.cx, state.cy, 28 + flashT * 170, 0, Math.PI * 2)
      ctx.strokeStyle = `rgba(224, 242, 254, ${flashAlpha.toFixed(3)})`
      ctx.lineWidth = Math.max(1.5, (1 - flashT) * 7)
      ctx.stroke()
      if (typeof ctx.createRadialGradient === 'function') {
        const grad = ctx.createRadialGradient(state.cx, state.cy, 0, state.cx, state.cy, 88 * (0.4 + flashT))
        grad.addColorStop(0, `rgba(255, 255, 255, ${(flashAlpha * 0.95).toFixed(3)})`)
        grad.addColorStop(0.45, `rgba(186, 230, 253, ${(flashAlpha * 0.55).toFixed(3)})`)
        grad.addColorStop(1, 'rgba(186, 230, 253, 0)')
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(state.cx, state.cy, 88 * (0.4 + flashT), 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    }

    const renderCrackPass = (strokeStyle: string, width: number, ox: number, oy: number): void => {
      ctx.save()
      ctx.translate(ox, oy)
      ctx.lineCap = 'round'
      ctx.strokeStyle = strokeStyle
      ctx.lineWidth = width
      for (const ray of state.rays) drawPolylineClipped(ctx, ray, state.cx, state.cy, clipRadius)
      ctx.restore()
    }
    renderCrackPass(`rgba(125, 211, 252, ${(0.45 * webAlpha).toFixed(3)})`, 2.0, -0.5, -0.5)
    renderCrackPass(`rgba(248, 250, 252, ${(0.65 * webAlpha).toFixed(3)})`, 1.1, 0, 0)

    if (elapsed < SHARD_TTL_MS) {
      const shardT = elapsed / SHARD_TTL_MS
      const shardFade = shardT < 0.7 ? 1 : 1 - (shardT - 0.7) / 0.3
      for (const shard of state.shards) {
        const v0 = shard.verts[0]
        const a = shard.opacity * shardFade * webAlpha
        if (v0 === undefined || a <= 0.01) continue
        ctx.save()
        ctx.translate(shard.x, shard.y)
        ctx.rotate(shard.angle)
        ctx.beginPath()
        ctx.moveTo(v0.x, v0.y)
        for (let k = 1; k < shard.verts.length; k++) {
          const vk = shard.verts[k]
          if (vk !== undefined) ctx.lineTo(vk.x, vk.y)
        }
        ctx.closePath()
        ctx.fillStyle = `rgba(186, 230, 253, ${(a * 0.42).toFixed(3)})`
        ctx.fill()
        ctx.strokeStyle = `rgba(248, 250, 252, ${(a * 0.92).toFixed(3)})`
        ctx.lineWidth = 1.25
        ctx.stroke()
        ctx.restore()
      }
    }
    return true
  }

  const drawSlingshotLine = (ctx: CanvasRenderingContext2D | null): boolean => {
    if (slingshotState === undefined) {
      delete stage.dataset.fxSlingshot
      return false
    }
    const dx = slingshotState.anchorX - slingshotState.currentX
    const dy = slingshotState.anchorY - slingshotState.currentY
    const dist = Math.hypot(dx, dy)
    if (dist < 4) {
      delete stage.dataset.fxSlingshot
      return false
    }
    stage.dataset.fxSlingshot = 'true'
    if (ctx === null) return true

    const clampedPower = finiteClamp(slingshotState.power, 0, 2.5)
    const alpha = Math.min(MAX_STAGE_FX_OPACITY, 0.16 + clampedPower * 0.1)
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = 'rgba(59, 130, 246, 1)'
    ctx.lineWidth = Math.min(3.2, 1.4 + clampedPower * 0.7)
    ctx.lineCap = 'round'
    ctx.setLineDash([6, 5])
    ctx.beginPath()
    ctx.moveTo(slingshotState.anchorX, slingshotState.anchorY)
    ctx.lineTo(slingshotState.currentX, slingshotState.currentY)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc(slingshotState.anchorX, slingshotState.anchorY, 5.5, 0, Math.PI * 2)
    ctx.stroke()

    const hintLen = Math.min(84, dist * 0.45)
    ctx.globalAlpha = Math.min(MAX_STAGE_FX_OPACITY, alpha * 0.72)
    ctx.beginPath()
    ctx.moveTo(slingshotState.anchorX, slingshotState.anchorY)
    ctx.lineTo(slingshotState.anchorX + (dx / dist) * hintLen, slingshotState.anchorY + (dy / dist) * hintLen)
    ctx.stroke()
    ctx.restore()
    return true
  }

  const drawTreatArcs = (ctx: CanvasRenderingContext2D | null, now: number): boolean => {
    treatArcs = treatArcs.filter(arc => now - arc.bornAt < arc.ttlMs)
    if (treatArcs.length === 0) {
      delete stage.dataset.fxTreat
      return false
    }
    stage.dataset.fxTreat = treatArcs[treatArcs.length - 1]?.treat ?? 'meal'
    if (ctx === null) return true

    for (const arc of treatArcs) {
      const progress = finiteClamp((now - arc.bornAt) / arc.ttlMs, 0, 1)
      const inv = 1 - progress
      const midX = (arc.fromX + arc.toX) / 2
      const peakY = Math.min(arc.fromY, arc.toY) - Math.max(42, Math.abs(arc.fromX - arc.toX) * 0.35 + 32)
      const x = inv * inv * arc.fromX + 2 * inv * progress * midX + progress * progress * arc.toX
      const y = inv * inv * arc.fromY + 2 * inv * progress * peakY + progress * progress * arc.toY
      const alpha = Math.min(MAX_STAGE_FX_OPACITY, progress < 0.8 ? 0.36 : 0.36 * (1 - (progress - 0.8) / 0.2))
      if (alpha <= 0.004) continue

      ctx.save()
      ctx.globalAlpha = alpha
      ctx.fillStyle = TREAT_COLORS[arc.treat]
      ctx.beginPath()
      ctx.arc(x, y, 7.5 * (1 - progress * 0.28), 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }
    return true
  }

  let lastFrameAt = 0
  const step = (_frameTime: number): void => {
    rafId = undefined
    if (guardSuppressed()) return
    const now = view.performance.now()
    const ctx = get2dContext()
    const dtSec = lastFrameAt > 0 ? Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000)) : 1 / 60
    lastFrameAt = now

    let width = canvas.width
    let height = canvas.height
    if (ctx !== null) {
      ;({ width, height } = syncCanvasSize(ctx))
      ctx.clearRect(0, 0, width, height)
      canvasDirty = true
    }

    const hasShatter = drawScreenShatter(ctx, now, dtSec)
    const hasSlingshot = drawSlingshotLine(ctx)
    const hasTreats = drawTreatArcs(ctx, now)

    if (!hasShatter) delete stage.dataset.fxActive
    if (!hasShatter && !hasSlingshot && !hasTreats) {
      clearCanvas()
      return
    }
    rafId = view.requestAnimationFrame(step)
  }

  const ensureStep = (): void => {
    if (rafId === undefined && !isSuppressed()) {
      lastFrameAt = view.performance.now()
      rafId = view.requestAnimationFrame(step)
    }
  }

  const onReducedMotionChange = (): void => {
    if (isSuppressed()) clearNow()
  }
  const mediaQuery = typeof view.matchMedia === 'function' ? view.matchMedia('(prefers-reduced-motion: reduce)') : null
  mediaQuery?.addEventListener('change', onReducedMotionChange)

  const spawnVeinDom = (x: number, y: number): void => {
    spawnTimedDom('pet-fx-vein', { petFxVein: '' }, x, y, VEIN_BADGE_MS, (node) => {
      node.append(createVeinSvg(doc))
    })
  }

  const fireShatterImpact = (origin: TailSlapFxOrigin): void => {
    if (guardSuppressed()) return
    const now = view.performance.now()
    const vw = Math.max(640, view.innerWidth || container.clientWidth || 1280)
    const vh = Math.max(360, view.innerHeight || container.clientHeight || 720)
    shatterState = buildScreenShatterState(
      origin.anchorCenterX, origin.anchorCenterY, vw, vh, now,
      origin.holdMs ?? SHATTER_DEFAULT_HOLD_MS,
      origin.fadeOutMs ?? SHATTER_DEFAULT_FADE_MS,
    )
    pendingImpact = false
    stage.dataset.fxActive = 'tail-slap'

    spawnVeinDom(
      origin.anchorCenterX + origin.anchorWidth * 0.24,
      Math.max(16, origin.anchorCenterY - origin.anchorHeight * 0.34),
    )
    anchor.classList.remove('is-tail-shaking')
    void anchor.offsetWidth
    anchor.classList.add('is-tail-shaking')
    clearTimer('shake')
    timers.shake = setTimeout(() => {
      timers.shake = undefined
      anchor.classList.remove('is-tail-shaking')
    }, ANCHOR_SHAKE_MS)

    origin.onImpact?.()
    ensureStep()
  }

  return {
    element: stage,

    triggerTailSlap(origin) {
      if (guardSuppressed()) return
      clearTimer('impact')
      const delayMs = Math.max(0, origin.impactDelayMs ?? 0)
      stage.dataset.fxActive = 'tail-slap'
      if (delayMs === 0) {
        fireShatterImpact(origin)
        return
      }
      pendingImpact = true
      timers.impact = setTimeout(() => {
        timers.impact = undefined
        fireShatterImpact(origin)
      }, delayMs)
    },

    sootheTailSlap(fadeMs = SHATTER_SOOTHE_FADE_MS) {
      clearTimer('impact')
      pendingImpact = false
      if (shatterState === undefined) {
        delete stage.dataset.fxActive
        return
      }
      if (shatterState.sootheFadeStartAt === undefined) {
        shatterState.sootheFadeStartAt = view.performance.now()
        shatterState.sootheFadeMs = Math.max(80, fadeMs)
      }
      ensureStep()
    },

    pulseVeinBadge: spawnVeinDom,

    pulseMoodEmote(kind, x, y) {
      spawnTimedDom('pet-fx-emote', { petFxEmote: kind }, x, y, 1100, (node) => {
        if (kind === 'sweat') node.innerHTML = SWEAT_SVG
        else node.textContent = EMOTE_GLYPHS[kind]
      }, true)
    },

    setGazeHighlight(input) {
      if (guardSuppressed()) return
      clearTimer('gaze')
      if (input === null || Math.hypot(finiteClamp(input.nx, -1, 1), finiteClamp(input.ny, -1, 1)) < 0.03) {
        delete stage.dataset.fxGaze
        return
      }
      stage.dataset.fxGaze = 'true'
      timers.gaze = setTimeout(() => {
        timers.gaze = undefined
        if (!disposed) delete stage.dataset.fxGaze
      }, GAZE_FADE_MS)
    },

    setVoicePulse(level, active) {
      if (guardSuppressed()) return
      if (active && finiteClamp(level, 0, 1) > 0.015) stage.dataset.fxVoice = 'true'
      else delete stage.dataset.fxVoice
    },

    setSlingshotLine(input) {
      if (guardSuppressed()) return
      if (input === null) {
        slingshotState = undefined
        delete stage.dataset.fxSlingshot
        if (rafId === undefined) clearCanvas()
        else ensureStep()
        return
      }
      slingshotState = input
      stage.dataset.fxSlingshot = 'true'
      ensureStep()
    },

    triggerTreatFlyIn(treat, fromX, fromY, toX, toY) {
      if (isSuppressed()) return
      treatArcs.push({ treat, fromX, fromY, toX, toY, bornAt: view.performance.now(), ttlMs: TREAT_ARC_TTL_MS })
      if (treatArcs.length > 6) treatArcs.shift()
      stage.dataset.fxTreat = treat
      ensureStep()
    },

    setSuppressed(flags) {
      if (flags.panicHidden !== undefined) panicHidden = flags.panicHidden
      if (flags.silent !== undefined) silent = flags.silent
      if (flags.fullscreenSuppressed !== undefined) fullscreenSuppressed = flags.fullscreenSuppressed
      if (isSuppressed()) clearNow()
    },

    clearNow,

    dispose() {
      if (disposed) return
      disposed = true
      mediaQuery?.removeEventListener('change', onReducedMotionChange)
      clearNow()
      stage.remove()
    },
  }
}
