/**
 * 桌宠全穿透舞台特效层（.pet-fx-stage）。
 * 挂载为 position: fixed; inset: 0; pointer-events: none; z-index: 48，绝不进入 syncInput 命中矩形，
 * 确保 100% 鼠标穿透与零抢焦点。提供：
 * 1. 60fps 巨鲸尾弧线横扫、半透明水珠滑落蒸发（opacity <= 0.4, 1.4s）、青筋气泡与 .pet-anchor 180ms 阻尼轻震；
 * 2. 可选柔光视线高光与轻柔说话声波脉冲圈（严格 opacity <= 0.4）；
 * 3. 遇到静默 / 紧急隐藏 / 全屏抑制或 prefers-reduced-motion 秒级清零。
 */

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

interface GlassShard {
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  vAngle: number
  size: number
  opacity: number
  verts: readonly { readonly x: number; readonly y: number }[]
}

interface ScreenShatterState {
  readonly cx: number
  readonly cy: number
  readonly maxRadius: number
  readonly impactAt: number
  readonly holdMs: number
  readonly fadeOutMs: number
  readonly rays: readonly (readonly { readonly x: number; readonly y: number }[])[]
  readonly forks: readonly (readonly { readonly x: number; readonly y: number }[])[]
  readonly rings: readonly (readonly { readonly x: number; readonly y: number }[])[]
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

  const rays: { x: number; y: number }[][] = []
  const forks: { x: number; y: number }[][] = []
  const rings: { x: number; y: number }[][] = []

  for (const baseAng of rayAngles) {
    const innerR = 14 + rng() * 10
    const midR = maxRadius * (0.48 + rng() * 0.16)
    const endR = maxRadius * (0.76 + rng() * 0.24)
    const midAng = baseAng + (rng() - 0.5) * 0.14
    const endAng = midAng + (rng() - 0.5) * 0.12
    rays.push([
      { x: cx + innerR * Math.cos(baseAng), y: cy + innerR * Math.sin(baseAng) },
      { x: cx + midR * Math.cos(midAng), y: cy + midR * Math.sin(midAng) },
      { x: cx + endR * Math.cos(endAng), y: cy + endR * Math.sin(endAng) },
    ])
  }

  const shards: GlassShard[] = Array.from({ length: 10 }, (_, idx) => {
    const ang = (idx / 10) * Math.PI * 2 + (rng() - 0.5) * 0.35
    const speed = 90 + rng() * 160
    const size = 4 + rng() * 6
    const nVerts = 4
    const verts = Array.from({ length: nVerts }, (__, vIdx) => {
      const va = (vIdx / nVerts) * Math.PI * 2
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
      size,
      opacity: 0.48 + rng() * 0.24,
      verts,
    }
  })

  return { cx, cy, maxRadius, impactAt, holdMs, fadeOutMs, rays, forks, rings, shards }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function prefersReducedMotion(view: Window): boolean {
  return typeof view.matchMedia === 'function' && view.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function createVeinSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('aria-hidden', 'true')
  const paths = [
    'M14 4 C14 11, 11 14, 4 14',
    'M18 4 C18 11, 21 14, 28 14',
    'M4 18 C11 18, 14 21, 14 28',
    'M28 18 C21 18, 18 21, 18 28',
  ]
  for (const d of paths) {
    const p = doc.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    p.setAttribute('fill', 'none')
    p.setAttribute('stroke', 'currentColor')
    p.setAttribute('stroke-width', '3.2')
    p.setAttribute('stroke-linecap', 'round')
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

  const stage = doc.createElement('div')
  stage.className = 'pet-fx-stage'
  stage.dataset.petFxStage = ''
  stage.style.pointerEvents = 'none'
  stage.setAttribute('aria-hidden', 'true')

  const canvas = doc.createElement('canvas')
  canvas.className = 'pet-fx-canvas'
  canvas.style.pointerEvents = 'none'
  stage.append(canvas)
  container.append(stage)

  let disposed = false
  let panicHidden = false
  let silent = false
  let fullscreenSuppressed = false
  let rafId: number | undefined
  let shakeTimer: ReturnType<typeof setTimeout> | undefined
  let impactTimer: ReturnType<typeof setTimeout> | undefined
  let gazeTimer: ReturnType<typeof setTimeout> | undefined
  const badgeTimers = new Set<ReturnType<typeof setTimeout>>()

  let shatterState: ScreenShatterState | undefined
  let pendingImpact = false

  let slingshotState: SlingshotLineInput | undefined
  let treatArcs: TreatArcFx[] = []
  let canvasDirty = false

  const isSuppressed = (): boolean =>
    disposed
    || panicHidden
    || silent
    || fullscreenSuppressed
    || doc.hidden
    || Boolean(container.hidden)
    || prefersReducedMotion(view)

  const get2dContext = (): CanvasRenderingContext2D | null => {
    if (typeof view.navigator.userAgent === 'string' && /jsdom/iu.test(view.navigator.userAgent)) {
      return null
    }
    try {
      return canvas.getContext('2d')
    } catch (_ctxErr) {
      // 无 canvas 2D 实现时安全降级为纯 DOM 状态标记，不阻断逻辑与单测。
      return null
    }
  }

  const MAX_STAGE_CANVAS_PIXELS = 1920 * 1080

  const syncCanvasSize = (ctx: CanvasRenderingContext2D): { width: number; height: number } => {
    const width = Math.max(1, view.innerWidth || 640)
    const height = Math.max(1, view.innerHeight || 480)
    const rawDpr = Math.min(2, Math.max(1, view.devicePixelRatio || 1))
    const maxScaleForBudget = Math.sqrt(MAX_STAGE_CANVAS_PIXELS / (width * height))
    const dpr = Math.max(0.5, Math.min(rawDpr, maxScaleForBudget))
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
    if (!canvasDirty) return
    canvasDirty = false
    const ctx = get2dContext()
    if (ctx !== null) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
    }
  }

  const clearNow = (): void => {
    if (rafId !== undefined) {
      view.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    if (shakeTimer !== undefined) {
      clearTimeout(shakeTimer)
      shakeTimer = undefined
    }
    if (impactTimer !== undefined) {
      clearTimeout(impactTimer)
      impactTimer = undefined
    }
    if (gazeTimer !== undefined) {
      clearTimeout(gazeTimer)
      gazeTimer = undefined
    }
    for (const timer of badgeTimers) clearTimeout(timer)
    badgeTimers.clear()
    shatterState = undefined
    pendingImpact = false
    slingshotState = undefined
    treatArcs = []
    anchor.classList.remove('is-tail-shaking')
    delete stage.dataset.fxActive
    delete stage.dataset.fxGaze
    delete stage.dataset.fxVoice
    delete stage.dataset.fxSlingshot
    delete stage.dataset.fxTreat
    for (const badge of stage.querySelectorAll('[data-pet-fx-vein]')) badge.remove()
    for (const emote of stage.querySelectorAll('[data-pet-fx-emote]')) emote.remove()
    for (const treatNode of stage.querySelectorAll('[data-pet-fx-treat]')) treatNode.remove()
    clearCanvas()
  }

  const EMOTE_GLYPHS: Readonly<Record<'zzz' | 'note' | 'sparkle', string>> = {
    zzz: 'Zzz',
    note: '♪',
    sparkle: '✦',
  }

  const spawnMoodEmote = (kind: 'zzz' | 'note' | 'sparkle' | 'sweat', x: number, y: number): void => {
    if (isSuppressed()) return
    const node = doc.createElement('div')
    node.className = 'pet-fx-emote'
    node.dataset.petFxEmote = kind
    node.setAttribute('aria-hidden', 'true')
    node.style.left = `${String(Math.round(x))}px`
    node.style.top = `${String(Math.round(y))}px`
    if (kind === 'sweat') {
      node.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.8C8 1.8 3.6 7 3.6 10.2a4.4 4.4 0 1 0 8.8 0C12.4 7 8 1.8 8 1.8Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>'
    } else {
      node.textContent = EMOTE_GLYPHS[kind]
    }
    stage.append(node)
    const timer = setTimeout(() => {
      badgeTimers.delete(timer)
      node.remove()
    }, 1100)
    badgeTimers.add(timer)
  }

  const spawnVeinDom = (x: number, y: number): void => {
    if (isSuppressed()) return
    const badge = doc.createElement('div')
    badge.className = 'pet-fx-vein'
    badge.dataset.petFxVein = ''
    badge.style.left = `${String(Math.round(x))}px`
    badge.style.top = `${String(Math.round(y))}px`
    badge.append(createVeinSvg(doc))
    stage.append(badge)
    const timer = setTimeout(() => {
      badgeTimers.delete(timer)
      badge.remove()
    }, VEIN_BADGE_MS)
    badgeTimers.add(timer)
  }

  const drawPolylineClipped = (
    ctx: CanvasRenderingContext2D,
    pts: readonly { readonly x: number; readonly y: number }[],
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
        const t = d1 === d0 ? 0 : clamp((clipRadius - d0) / (d1 - d0), 0, 1)
        if (t > 0) {
          ctx.lineTo(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t)
        }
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
    return clamp(webAlpha, 0, 1)
  }

  const drawScreenShatter = (
    ctx: CanvasRenderingContext2D | null,
    now: number,
    dtSec: number,
  ): boolean => {
    const state = shatterState
    if (state === undefined) return pendingImpact
    const webAlpha = isShatterAlive(state, now)
    if (webAlpha <= 0.005) {
      shatterState = undefined
      return pendingImpact
    }

    const elapsed = Math.max(0, now - state.impactAt)
    const spreadRatio = clamp(elapsed / SHATTER_SPREAD_MS, 0.18, 1)
    const clipRadius = state.maxRadius * spreadRatio

    for (const shard of state.shards) {
      if (elapsed < SHARD_TTL_MS) {
        shard.vx *= Math.exp(-1.5 * dtSec)
        shard.vy += 540 * dtSec
        shard.x += shard.vx * dtSec
        shard.y += shard.vy * dtSec
        shard.angle += shard.vAngle * dtSec
      }
    }

    if (ctx === null) return true

    // 1. 冲击波折射光环 + 中心白蓝碎裂星芒 (0..240ms)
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

    // 2. 轻量局部动漫冲击线（无全屏蛛网折线）
    const renderCrackPass = (
      strokeStyle: string,
      primaryWidth: number,
      offsetX: number,
      offsetY: number,
    ): void => {
      ctx.save()
      ctx.translate(offsetX, offsetY)
      ctx.lineCap = 'round'
      ctx.strokeStyle = strokeStyle
      ctx.lineWidth = primaryWidth
      for (const ray of state.rays) drawPolylineClipped(ctx, ray, state.cx, state.cy, clipRadius)
      ctx.restore()
    }

    renderCrackPass(`rgba(125, 211, 252, ${(0.45 * webAlpha).toFixed(3)})`, 2.0, -0.5, -0.5)
    renderCrackPass(`rgba(248, 250, 252, ${(0.65 * webAlpha).toFixed(3)})`, 1.1, 0, 0)

    // 3. 28 片立体倒角碎玻璃渣重力飞溅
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

    const clampedPower = clamp(slingshotState.power, 0, 2.5)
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

    // 锚点圆环
    ctx.beginPath()
    ctx.arc(slingshotState.anchorX, slingshotState.anchorY, 5.5, 0, Math.PI * 2)
    ctx.stroke()

    // 弹射反方向轻微瞄准指示线
    const hintLen = Math.min(84, dist * 0.45)
    const ux = dx / dist
    const uy = dy / dist
    ctx.globalAlpha = Math.min(MAX_STAGE_FX_OPACITY, alpha * 0.72)
    ctx.beginPath()
    ctx.moveTo(slingshotState.anchorX, slingshotState.anchorY)
    ctx.lineTo(slingshotState.anchorX + ux * hintLen, slingshotState.anchorY + uy * hintLen)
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
      const progress = clamp((now - arc.bornAt) / arc.ttlMs, 0, 1)
      const inv = 1 - progress
      const midX = (arc.fromX + arc.toX) / 2
      const peakY = Math.min(arc.fromY, arc.toY) - Math.max(42, Math.abs(arc.fromX - arc.toX) * 0.35 + 32)
      const x = inv * inv * arc.fromX + 2 * inv * progress * midX + progress * progress * arc.toX
      const y = inv * inv * arc.fromY + 2 * inv * progress * peakY + progress * progress * arc.toY
      const alpha = Math.min(MAX_STAGE_FX_OPACITY, progress < 0.8 ? 0.36 : 0.36 * (1 - (progress - 0.8) / 0.2))
      if (alpha <= 0.004) continue

      ctx.save()
      ctx.globalAlpha = alpha
      const color = arc.treat === 'drink'
        ? 'rgba(56, 189, 248, 1)'
        : arc.treat === 'token'
          ? 'rgba(250, 204, 21, 1)'
          : 'rgba(251, 146, 60, 1)'
      ctx.fillStyle = color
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
    if (isSuppressed()) {
      clearNow()
      return
    }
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

    if (!hasShatter) {
      delete stage.dataset.fxActive
    }
    if (!hasShatter && !hasSlingshot && !hasTreats) {
      if (ctx !== null) ctx.clearRect(0, 0, width, height)
      canvasDirty = false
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

  const fireShatterImpact = (origin: TailSlapFxOrigin): void => {
    if (isSuppressed()) {
      clearNow()
      return
    }
    const now = view.performance.now()
    const vw = Math.max(640, view.innerWidth || container.clientWidth || 1280)
    const vh = Math.max(360, view.innerHeight || container.clientHeight || 720)
    const holdMs = origin.holdMs ?? SHATTER_DEFAULT_HOLD_MS
    const fadeOutMs = origin.fadeOutMs ?? SHATTER_DEFAULT_FADE_MS

    shatterState = buildScreenShatterState(
      origin.anchorCenterX,
      origin.anchorCenterY,
      vw,
      vh,
      now,
      holdMs,
      fadeOutMs,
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
    if (shakeTimer !== undefined) clearTimeout(shakeTimer)
    shakeTimer = setTimeout(() => {
      shakeTimer = undefined
      anchor.classList.remove('is-tail-shaking')
    }, ANCHOR_SHAKE_MS)

    origin.onImpact?.()
    ensureStep()
  }

  return {
    element: stage,

    triggerTailSlap(origin) {
      if (isSuppressed()) {
        clearNow()
        return
      }
      if (impactTimer !== undefined) {
        clearTimeout(impactTimer)
        impactTimer = undefined
      }
      const delayMs = Math.max(0, origin.impactDelayMs ?? 0)
      stage.dataset.fxActive = 'tail-slap'
      if (delayMs === 0) {
        fireShatterImpact(origin)
        return
      }
      pendingImpact = true
      impactTimer = setTimeout(() => {
        impactTimer = undefined
        fireShatterImpact(origin)
      }, delayMs)
    },

    sootheTailSlap(fadeMs = SHATTER_SOOTHE_FADE_MS) {
      if (impactTimer !== undefined) {
        clearTimeout(impactTimer)
        impactTimer = undefined
        pendingImpact = false
      }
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

    pulseVeinBadge(x, y) {
      spawnVeinDom(x, y)
    },

    pulseMoodEmote(kind, x, y) {
      spawnMoodEmote(kind, x, y)
    },

    setGazeHighlight(input) {
      if (isSuppressed()) {
        clearNow()
        return
      }
      if (gazeTimer !== undefined) {
        clearTimeout(gazeTimer)
        gazeTimer = undefined
      }
      if (input === null) {
        delete stage.dataset.fxGaze
        return
      }
      const nx = clamp(input.nx, -1, 1)
      const ny = clamp(input.ny, -1, 1)
      if (Math.hypot(nx, ny) < 0.03) {
        delete stage.dataset.fxGaze
        return
      }
      stage.dataset.fxGaze = 'true'
      gazeTimer = setTimeout(() => {
        gazeTimer = undefined
        if (!disposed) delete stage.dataset.fxGaze
      }, GAZE_FADE_MS)
    },

    setVoicePulse(level, active) {
      if (isSuppressed()) {
        clearNow()
        return
      }
      const clamped = active ? clamp(level, 0, 1) : 0
      if (active && clamped > 0.015) stage.dataset.fxVoice = 'true'
      else delete stage.dataset.fxVoice
    },

    setSlingshotLine(input) {
      if (isSuppressed()) {
        clearNow()
        return
      }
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
      const now = view.performance.now()
      treatArcs.push({ treat, fromX, fromY, toX, toY, bornAt: now, ttlMs: TREAT_ARC_TTL_MS })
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
