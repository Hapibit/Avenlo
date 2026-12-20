/**
 * 网页端桌宠第四面墙舞台特效层与碎屏音效。
 * 挂载单个全视口鼠标穿透覆层 `[data-avenlo-pet-fx="true"]`，提供：
 * 1. L3 巨尾拍屏钢化玻璃碎裂 Canvas（12 条非对称锯齿主裂纹楔形、锐角 Y 型分支、6 条近核不连续弦裂微纹、
 *    5–6 块折射玻璃切面、锯齿结晶撞击核、三遍零宽尖端渐细材质层、220ms 冲击闪环、24 片尖锐碎玻璃、4.6s 滞留 + 0.7s 淡出、0.35s 哄好消散）；
 * 2. 轻量 DOM 悬浮表情微粒（爱心 / 星光 / 青筋 / Zzz / 音符）与投喂抛物线飞入（最多 16 个活跃节点）；
 * 3. WebAudio 延迟解锁与三层合成碎屏音效（低频三角波闷响 + 带通脆裂噪声 + 4 枚清脆高频玻璃余音）。
 */
import type { PetFeedingTreat } from '@deepseek-ai/dsh-avenlo-pet/desktop'

/** 网页端桌宠悬浮表情微粒类型。 */
export type WebPetEmoteKind = 'heart' | 'sparkle' | 'anger' | 'zzz' | 'note'

/** 弹弓拉射可视化皮筋输入（视口坐标）。 */
export interface WebPetSlingshotLineInput {
  readonly anchorX: number
  readonly anchorY: number
  readonly currentX: number
  readonly currentY: number
  readonly power: number
}

/** 网页端桌宠舞台特效层句柄。 */
export interface WebPetStageFxHandle {
  /** 固定定位、全视口鼠标穿透的特效根覆层。 */
  readonly element: HTMLDivElement
  /** 在指定视口坐标触发 L3 巨尾拍屏全屏碎裂特效。 */
  triggerTailSlapShatter(x: number, y: number): void
  /** 被摸头或投喂哄好时，快速平缓消散当前碎屏裂纹（默认 350ms）。 */
  soothe(fadeMs?: number): void
  /** 更新或清除双击弹弓拉射的虚线皮筋与反向瞄准指示线。 */
  setSlingshotLine(input: WebPetSlingshotLineInput | null): void
  /** 在指定视口坐标周围绽放一组爱心微粒。 */
  burstHearts(x: number, y: number, count?: number): void
  /** 在指定视口坐标周围绽放一组星光微粒。 */
  burstSparkles(x: number, y: number, count?: number): void
  /** 在指定视口坐标生成单枚表情微粒。 */
  spawnEmote(x: number, y: number, kind: WebPetEmoteKind): void
  /** 生成从工具栏飞向桌宠的投喂抛物线微粒。 */
  spawnTreatArc(fromX: number, fromY: number, toX: number, toY: number, treat: PetFeedingTreat): void
  /** 在真实用户指针手势内懒初始化并恢复 WebAudio AudioContext。 */
  unlockAudio(): void
  /** 播放三层合成碎屏音效（低频闷响 + 带通裂纹噪声 + 高频玻璃余音）。 */
  playShatterSound(): void
  /** 播放抛掷撞墙/落地时的轻弹闷响音效。 */
  playBounceSound(speed?: number): void
  /** 空中高速接住宠物时爆出暖色粒子烟花与 `+N` 计分浮牌。 */
  spawnCatchScore(x: number, y: number, score: number, speed: number, size: number): void
  /** 立即清空当前画布、计时器与悬浮微粒节点。 */
  clearNow(): void
  /** 卸载覆层 DOM、取消 rAF/计时器并关闭 AudioContext。 */
  dispose(): void
}

/** 钢化玻璃碎裂几何点坐标。 */
export interface Point2D {
  readonly x: number
  readonly y: number
}

/** 撞击核周围的半透明折射玻璃切面。 */
export interface GlassFacet {
  readonly verts: readonly Point2D[]
  readonly gradStart: Point2D
  readonly gradEnd: Point2D
}

/** 飞溅的尖锐碎玻璃微粒状态。 */
export interface GlassShard {
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  vAngle: number
  opacity: number
  readonly verts: readonly Point2D[]
}

/** L3 巨尾拍屏钢化玻璃碎裂完整几何与生命周期状态。 */
export interface ShatterWebState {
  readonly cx: number
  readonly cy: number
  readonly maxRadius: number
  readonly impactAt: number
  readonly holdMs: number
  readonly fadeOutMs: number
  readonly rays: readonly (readonly Point2D[])[]
  readonly forks: readonly (readonly Point2D[])[]
  readonly microChords: readonly (readonly Point2D[])[]
  readonly facets: readonly GlassFacet[]
  readonly craterCore: readonly Point2D[]
  readonly craterInner: readonly Point2D[]
  readonly shards: GlassShard[]
  sootheFadeStartAt?: number
  sootheFadeMs?: number
}

/** 渐细裂纹楔形收尖模式。 */
export type TaperedCrackMode = 'to-tip' | 'both-ends'

interface ActiveFxNode {
  readonly el: HTMLDivElement
  timer: ReturnType<typeof setTimeout> | undefined
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_ACTIVE_FX_NODES = 16
const MAX_CANVAS_PIXELS = 1920 * 1080
const SHATTER_SPREAD_MS = 130
const SHATTER_FLASH_MS = 220
const SHATTER_HOLD_MS = 4600
const SHATTER_FADE_MS = 700
const SHATTER_SOOTHE_MS = 350
const SHARD_TTL_MS = 960
const EMOTE_BASE_DURATION_MS = 920
const TREAT_ARC_DURATION_MS = 480

const EMOTE_GLYPHS: Readonly<Record<Exclude<WebPetEmoteKind, 'anger'>, string>> = {
  heart: '♥',
  sparkle: '✦',
  zzz: 'Zzz',
  note: '♪',
}

const TREAT_GLYPHS: Readonly<Record<PetFeedingTreat, string>> = {
  meal: '🍙',
  drink: '🍉',
  token: '✦',
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function createDeterministicRng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function createAngerVeinSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '18')
  svg.setAttribute('height', '18')
  svg.setAttribute('aria-hidden', 'true')
  const paths = [
    'M10 3 C10 8.5, 8.5 10, 3 10',
    'M14 3 C14 8.5, 15.5 10, 21 10',
    'M3 14 C8.5 14, 10 15.5, 10 21',
    'M21 14 C15.5 14, 14 15.5, 14 21',
  ]
  for (const d of paths) {
    const path = doc.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    path.setAttribute('fill', 'none')
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '2.6')
    path.setAttribute('stroke-linecap', 'round')
    svg.appendChild(path)
  }
  return svg
}

function samplePolylineAtRadius(
  pts: readonly Point2D[],
  cx: number,
  cy: number,
  targetRadius: number,
): Point2D {
  const first = pts[0]
  if (first === undefined) return { x: cx, y: cy }
  let prev = first
  let prevDist = Math.hypot(prev.x - cx, prev.y - cy)
  if (targetRadius <= prevDist) return prev
  for (let i = 1; i < pts.length; i += 1) {
    const curr = pts[i]
    if (curr === undefined) continue
    const currDist = Math.hypot(curr.x - cx, curr.y - cy)
    if (targetRadius <= currDist) {
      const span = currDist - prevDist
      const t = span <= 1e-4 ? 0 : clamp((targetRadius - prevDist) / span, 0, 1)
      return {
        x: prev.x + (curr.x - prev.x) * t,
        y: prev.y + (curr.y - prev.y) * t,
      }
    }
    prev = curr
    prevDist = currDist
  }
  return prev
}

/**
 * 生成非对称钢化玻璃碎裂几何：12 条变长锯齿主裂纹、锐角 Y 型分支、6 条近核不连续微弦裂、
 * 6 块折射玻璃切面、锯齿多边形结晶撞击核以及 24 片尖锐玻璃飞溅碎片。
 * @param cx 撞击震源 X 坐标。
 * @param cy 撞击震源 Y 坐标。
 * @param vw 当前视口宽度。
 * @param vh 当前视口高度。
 * @param impactAt 触发时间戳（ms）。
 * @returns 确定性生成的碎裂几何状态。
 */
export function buildShatterWebState(
  cx: number,
  cy: number,
  vw: number,
  vh: number,
  impactAt: number,
): ShatterWebState {
  const rng = createDeterministicRng(20261203 ^ Math.round(cx * 37 + cy * 19))
  const farCorner = Math.hypot(Math.max(cx, vw - cx), Math.max(cy, vh - cy))
  const maxRadius = clamp(Math.min(Math.min(vw, vh) * 0.24, farCorner * 0.42), 138, 212)

  // 12 条非均匀角度分布的主裂纹，避免等分车轮感
  const rayCount = 12
  const angleWeights = Array.from({ length: rayCount }, () => 0.62 + rng() * 0.82)
  const weightSum = angleWeights.reduce((acc, w) => acc + w, 0)
  const angleOffset = rng() * Math.PI * 2
  const baseAngles: number[] = []
  let accAngle = angleOffset
  for (const w of angleWeights) {
    baseAngles.push(accAngle)
    accAngle += (w / weightSum) * Math.PI * 2
  }

  const rays: Point2D[][] = []
  const forks: Point2D[][] = []

  for (let idx = 0; idx < baseAngles.length; idx += 1) {
    const startAngle = baseAngles[idx] ?? 0
    const isHero = idx % 4 === 0 || (idx === 2 && rng() > 0.35)
    const rayLength = isHero
      ? maxRadius * (0.86 + rng() * 0.14)
      : maxRadius * (0.52 + rng() * 0.33)
    const segments = 6
    const startR = 2.6 + rng() * 1.4
    const pts: Point2D[] = [{ x: cx + Math.cos(startAngle) * startR, y: cy + Math.sin(startAngle) * startR }]
    let currentAngle = startAngle
    let prevFrac = 0.04
    let prevRadius = startR
    for (let seg = 1; seg <= segments; seg += 1) {
      const baseFrac = seg / segments
      const frac = seg === segments
        ? 1
        : clamp(baseFrac + (rng() - 0.5) * 0.08, prevFrac + 0.09, 0.94)
      const kink = (rng() - 0.5) * (seg <= 4 ? 0.22 : 0.14)
      currentAngle = clamp(currentAngle + kink, startAngle - 0.14, startAngle + 0.14)
      const radius = Math.max(prevRadius + 4, rayLength * frac)
      pts.push({
        x: cx + Math.cos(currentAngle) * radius,
        y: cy + Math.sin(currentAngle) * radius,
      })
      prevFrac = frac
      prevRadius = radius
    }
    rays.push(pts)

    // 锐角 Y 型二次分支（约 14°–30°），向外自然收尖至 0px
    if (rng() > 0.18) {
      const originIdx = rng() > 0.45 ? 2 : 3
      const originPt = pts[originIdx]
      const prevPt = pts[originIdx - 1]
      if (originPt !== undefined && prevPt !== undefined) {
        const parentAngle = Math.atan2(originPt.y - prevPt.y, originPt.x - prevPt.x)
        const side = (idx % 2 === 0 ? 1 : -1) * (rng() > 0.25 ? 1 : -1)
        const branchDir = parentAngle + side * (0.24 + rng() * 0.28)
        const originDist = Math.hypot(originPt.x - cx, originPt.y - cy)
        const maxRemain = Math.max(22, maxRadius * 1.01 - originDist)
        const branchLen = Math.min(maxRemain, maxRadius * (0.16 + rng() * 0.22))
        const forkPts: Point2D[] = [originPt]
        let fAngle = branchDir
        let curPt = originPt
        let curDist = originDist
        const forkSteps = [0.34, 0.69, 1] as const
        let prevStep = 0
        for (const step of forkSteps) {
          fAngle += (rng() - 0.5) * 0.14
          const segLen = branchLen * (step - prevStep)
          let nx = curPt.x + Math.cos(fAngle) * segLen
          let ny = curPt.y + Math.sin(fAngle) * segLen
          const nextDist = Math.hypot(nx - cx, ny - cy)
          if (nextDist <= curDist + 2) {
            const radialAngle = Math.atan2(curPt.y - cy, curPt.x - cx) + side * 0.18
            nx = curPt.x + Math.cos(radialAngle) * segLen
            ny = curPt.y + Math.sin(radialAngle) * segLen
          }
          curPt = { x: nx, y: ny }
          curDist = Math.hypot(curPt.x - cx, curPt.y - cy)
          forkPts.push(curPt)
          prevStep = step
        }
        forks.push(forkPts)

        // 长主裂纹外侧再萌生一枚细小反向 Y 尖枝
        if (isHero && pts[4] !== undefined && pts[3] !== undefined && rng() > 0.35) {
          const spurOrigin = pts[4]
          const spurPrev = pts[3]
          const spurParentAngle = Math.atan2(spurOrigin.y - spurPrev.y, spurOrigin.x - spurPrev.x)
          const spurAngle = spurParentAngle - side * (0.22 + rng() * 0.22)
          const spurLen = maxRadius * (0.11 + rng() * 0.08)
          const midPt = {
            x: spurOrigin.x + Math.cos(spurAngle) * (spurLen * 0.54),
            y: spurOrigin.y + Math.sin(spurAngle) * (spurLen * 0.54),
          }
          const tipAngle = spurAngle + (rng() - 0.5) * 0.12
          const tipPt = {
            x: midPt.x + Math.cos(tipAngle) * (spurLen * 0.46),
            y: midPt.y + Math.sin(tipAngle) * (spurLen * 0.46),
          }
          forks.push([spurOrigin, midPt, tipPt])
        }
      }
    }
  }

  // 仅 6 条不连续、斜向错位的近核微弦裂（0.13..0.34 * maxRadius），杜绝同心蛛网环
  const chordShift = Math.floor(rng() * rayCount)
  const chordSectorPattern = [0, 1, 3, 5, 7, 10] as const
  const microChords: Point2D[][] = []
  let prevChordFrac = -1
  let prevSectorIdx = -10
  for (const offset of chordSectorPattern) {
    const sectorIdx = (offset + chordShift) % rayCount
    const rayA = rays[sectorIdx]
    const rayB = rays[(sectorIdx + 1) % rayCount]
    if (rayA === undefined || rayB === undefined) continue
    let fracA = 0.14 + rng() * 0.17
    if (offset - prevSectorIdx === 1 && Math.abs(fracA - prevChordFrac) < 0.07) {
      fracA = prevChordFrac > 0.23 ? 0.14 + rng() * 0.05 : 0.27 + rng() * 0.05
    }
    const fracB = clamp(fracA + (rng() - 0.5) * 0.11, 0.13, 0.34)
    prevChordFrac = fracA
    prevSectorIdx = offset

    const pA = samplePolylineAtRadius(rayA, cx, cy, maxRadius * fracA)
    const pB = samplePolylineAtRadius(rayB, cx, cy, maxRadius * fracB)
    const dA = Math.hypot(pA.x - cx, pA.y - cy)
    const dB = Math.hypot(pB.x - cx, pB.y - cy)
    const start = dA <= dB ? pA : pB
    const end = dA <= dB ? pB : pA
    const dx = end.x - start.x
    const dy = end.y - start.y
    const chordLen = Math.hypot(dx, dy)
    if (chordLen < 3.5) continue
    const px = -dy / chordLen
    const py = dx / chordLen
    const jitter1 = (rng() - 0.5) * Math.min(6, chordLen * 0.22)
    const jitter2 = (rng() - 0.5) * Math.min(5, chordLen * 0.18)
    const mid1 = {
      x: start.x + dx * 0.36 + px * jitter1,
      y: start.y + dy * 0.36 + py * jitter1,
    }
    const mid2 = {
      x: start.x + dx * 0.72 + px * jitter2,
      y: start.y + dy * 0.72 + py * jitter2,
    }
    microChords.push([start, mid1, mid2, end])
  }

  // 6 块环绕撞击核的半透明三角 / 四边形折射玻璃切面
  const facetShift = (chordShift + 1) % rayCount
  const facetSectors = [0, 2, 4, 6, 8, 10] as const
  const facets: GlassFacet[] = []
  for (let fIdx = 0; fIdx < facetSectors.length; fIdx += 1) {
    const sector = ((facetSectors[fIdx] ?? 0) + facetShift) % rayCount
    const rayA = rays[sector]
    const rayB = rays[(sector + 1) % rayCount]
    if (rayA === undefined || rayB === undefined) continue
    const isQuad = fIdx % 2 === 0
    if (isQuad) {
      const rInA = maxRadius * (0.055 + rng() * 0.045)
      const rInB = maxRadius * (0.055 + rng() * 0.045)
      const rOutA = maxRadius * (0.20 + rng() * 0.17)
      const rOutB = maxRadius * (0.17 + rng() * 0.16)
      const p0 = samplePolylineAtRadius(rayA, cx, cy, rInA)
      const p1 = samplePolylineAtRadius(rayA, cx, cy, rOutA)
      const p2 = samplePolylineAtRadius(rayB, cx, cy, rOutB)
      const p3 = samplePolylineAtRadius(rayB, cx, cy, rInB)
      const flipGrad = fIdx % 4 === 0
      facets.push({
        verts: [p0, p1, p2, p3],
        gradStart: flipGrad ? p0 : p1,
        gradEnd: flipGrad ? p2 : p3,
      })
    } else {
      const rApex = 5.5 + rng() * 3.5
      const rOutA = maxRadius * (0.16 + rng() * 0.16)
      const rOutB = maxRadius * (0.14 + rng() * 0.15)
      const aAngle = baseAngles[sector] ?? 0
      const bAngle = baseAngles[(sector + 1) % rayCount] ?? (aAngle + 0.4)
      const apexAngle = aAngle + (((bAngle - aAngle + Math.PI * 2) % (Math.PI * 2)) * 0.5)
      const p0 = { x: cx + Math.cos(apexAngle) * rApex, y: cy + Math.sin(apexAngle) * rApex }
      const p1 = samplePolylineAtRadius(rayA, cx, cy, rOutA)
      const p2 = samplePolylineAtRadius(rayB, cx, cy, rOutB)
      facets.push({
        verts: [p0, p1, p2],
        gradStart: p1,
        gradEnd: p2,
      })
    }
  }

  // 不规则锯齿多边形结晶撞击核（非规则圆形）
  const craterVertCount = 10
  const craterCore: Point2D[] = Array.from({ length: craterVertCount }, (_, idx) => {
    const a = angleOffset + (idx / craterVertCount) * Math.PI * 2 + (rng() - 0.5) * 0.24
    const r = idx % 2 === 0 ? 8.8 + rng() * 4.4 : 4.6 + rng() * 2.6
    return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r }
  })
  const innerOffsetX = (rng() - 0.5) * 1.6
  const innerOffsetY = (rng() - 0.5) * 1.6
  const craterInner: Point2D[] = Array.from({ length: 7 }, (_, idx) => {
    const a = angleOffset * 0.7 + (idx / 7) * Math.PI * 2 + (rng() - 0.5) * 0.3
    const r = idx % 2 === 0 ? 3.8 + rng() * 1.8 : 1.9 + rng() * 1.2
    return { x: cx + innerOffsetX + Math.cos(a) * r, y: cy + innerOffsetY + Math.sin(a) * r }
  })

  // 24 片细长尖锐碎玻璃微粒（重力抛射 + 自旋）
  const shards: GlassShard[] = Array.from({ length: 24 }, (_, idx) => {
    const angle = (idx / 24) * Math.PI * 2 + (rng() - 0.5) * 0.32
    const speed = 130 + rng() * 290
    const size = 4.6 + rng() * 8.2
    const verts: Point2D[] = idx % 3 === 0
      ? [
        { x: size * (1.1 + rng() * 0.35), y: 0 },
        { x: -size * (0.48 + rng() * 0.25), y: size * (0.34 + rng() * 0.22) },
        { x: -size * (0.32 + rng() * 0.24), y: -size * (0.3 + rng() * 0.22) },
      ]
      : [
        { x: size * (1.05 + rng() * 0.32), y: (rng() - 0.5) * size * 0.18 },
        { x: (rng() - 0.4) * size * 0.35, y: size * (0.32 + rng() * 0.24) },
        { x: -size * (0.72 + rng() * 0.32), y: (rng() - 0.5) * size * 0.22 },
        { x: (rng() - 0.6) * size * 0.35, y: -size * (0.28 + rng() * 0.22) },
      ]
    return {
      x: cx + Math.cos(angle) * (8 + rng() * 24),
      y: cy + Math.sin(angle) * (8 + rng() * 24),
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - (55 + rng() * 115),
      angle: rng() * Math.PI * 2,
      vAngle: (rng() - 0.5) * 11,
      opacity: 0.62 + rng() * 0.32,
      verts,
    }
  })

  return {
    cx,
    cy,
    maxRadius,
    impactAt,
    holdMs: SHATTER_HOLD_MS,
    fadeOutMs: SHATTER_FADE_MS,
    rays,
    forks,
    microChords,
    facets,
    craterCore,
    craterInner,
    shards,
  }
}

/** Minimal 2D canvas path context required to draw tapered shatter crack wedges. */
export interface ShatterCrackCanvasContext {
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  closePath(): void
  fill(): void
}

/** Minimal 2D canvas rendering context required to draw the shatter web effect. */
export interface ShatterRenderCanvasContext extends ShatterCrackCanvasContext {
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  lineJoin: CanvasLineJoin
  save(): void
  restore(): void
  translate(x: number, y: number): void
  rotate(angle: number): void
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void
  stroke(): void
  createLinearGradient?(x0: number, y0: number, x1: number, y1: number): CanvasGradient
  createRadialGradient?(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradient
}

/**
 * 将锯齿折线转换为从起始宽度平滑收窄至字面 0px 锐针尖端的闭合楔形多边形并填充绘制。
 * @param ctx 2D 渲染上下文。
 * @param pts 折线顶点序列（按从近核到远端排列）。
 * @param cx 撞击震源 X 坐标。
 * @param cy 撞击震源 Y 坐标。
 * @param clipRadius 当前扩散波前裁切半径。
 * @param startWidth 楔形最宽处像素宽度。
 * @param mode `'to-tip'` 从起点渐细至 0px 尖端；`'both-ends'` 两端均收至 0px 锐尖。
 */
export function drawTaperedCrackWedge(
  ctx: ShatterCrackCanvasContext,
  pts: readonly Point2D[],
  cx: number,
  cy: number,
  clipRadius: number,
  startWidth: number,
  mode: TaperedCrackMode = 'to-tip',
): void {
  const first = pts[0]
  if (first === undefined || pts.length < 2 || startWidth <= 0) return
  if (Math.hypot(first.x - cx, first.y - cy) > clipRadius) return

  const clippedPts: Point2D[] = [first]
  for (let i = 1; i < pts.length; i += 1) {
    const p0 = pts[i - 1]
    const p1 = pts[i]
    if (p0 === undefined || p1 === undefined) continue
    const d0 = Math.hypot(p0.x - cx, p0.y - cy)
    if (d0 > clipRadius) break
    const d1 = Math.hypot(p1.x - cx, p1.y - cy)
    if (d1 <= clipRadius) {
      clippedPts.push(p1)
    } else {
      const t = d1 === d0 ? 0 : clamp((clipRadius - d0) / (d1 - d0), 0, 1)
      if (t > 0.001) {
        clippedPts.push({
          x: p0.x + (p1.x - p0.x) * t,
          y: p0.y + (p1.y - p0.y) * t,
        })
      }
      break
    }
  }

  // 过滤重合点，避免法向量除零
  const visiblePts: Point2D[] = []
  for (const pt of clippedPts) {
    const last = visiblePts[visiblePts.length - 1]
    if (last === undefined || Math.hypot(pt.x - last.x, pt.y - last.y) > 1e-3) {
      visiblePts.push(pt)
    }
  }
  if (visiblePts.length < 2) return

  // 双端收尖且仅剩两顶点时补中点，形成锐菱形针体避免零面积退化
  if (mode === 'both-ends' && visiblePts.length === 2) {
    const a = visiblePts[0]
    const b = visiblePts[1]
    if (a !== undefined && b !== undefined) {
      visiblePts.splice(1, 0, { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 })
    }
  }

  const n = visiblePts.length
  const cumLen: number[] = [0]
  for (let i = 1; i < n; i += 1) {
    const prev = visiblePts[i - 1]
    const curr = visiblePts[i]
    const segLen = prev !== undefined && curr !== undefined ? Math.hypot(curr.x - prev.x, curr.y - prev.y) : 0
    cumLen.push((cumLen[i - 1] ?? 0) + segLen)
  }
  const totalLen = cumLen[n - 1] ?? 0
  if (totalLen < 0.5) return

  const leftEdge: Point2D[] = []
  const rightEdge: Point2D[] = []
  const halfStart = startWidth * 0.5

  for (let i = 0; i < n; i += 1) {
    const pt = visiblePts[i]
    if (pt === undefined) continue
    const u = (cumLen[i] ?? 0) / totalLen
    const isTip = i === n - 1
    const isPinchedStart = mode === 'both-ends' && i === 0
    if (isTip || isPinchedStart) {
      leftEdge.push(pt)
      rightEdge.push(pt)
      continue
    }
    const halfW = mode === 'both-ends'
      ? halfStart * Math.sin(Math.PI * u)
      : halfStart * Math.pow(Math.max(0, 1 - u), 0.9)

    let nx = 0
    let ny = 0
    const prev = i > 0 ? visiblePts[i - 1] : undefined
    const next = i < n - 1 ? visiblePts[i + 1] : undefined
    let nPrevX = 0
    let nPrevY = 0
    let hasPrev = false
    if (prev !== undefined) {
      const dx = pt.x - prev.x
      const dy = pt.y - prev.y
      const len = Math.hypot(dx, dy)
      if (len > 1e-4) {
        nPrevX = -dy / len
        nPrevY = dx / len
        hasPrev = true
      }
    }
    let nNextX = 0
    let nNextY = 0
    let hasNext = false
    if (next !== undefined) {
      const dx = next.x - pt.x
      const dy = next.y - pt.y
      const len = Math.hypot(dx, dy)
      if (len > 1e-4) {
        nNextX = -dy / len
        nNextY = dx / len
        hasNext = true
      }
    }

    if (hasPrev && hasNext) {
      const bx = nPrevX + nNextX
      const by = nPrevY + nNextY
      const bLen = Math.hypot(bx, by)
      if (bLen > 1e-4) {
        const ux = bx / bLen
        const uy = by / bLen
        const dot = ux * nNextX + uy * nNextY
        const miter = clamp(1 / Math.max(0.45, dot), 1, 1.85)
        nx = ux * miter
        ny = uy * miter
      } else {
        nx = nNextX
        ny = nNextY
      }
    } else if (hasNext) {
      nx = nNextX
      ny = nNextY
    } else if (hasPrev) {
      nx = nPrevX
      ny = nPrevY
    }

    leftEdge.push({ x: pt.x + nx * halfW, y: pt.y + ny * halfW })
    rightEdge.push({ x: pt.x - nx * halfW, y: pt.y - ny * halfW })
  }

  const tip = visiblePts[n - 1]
  const startLeft = leftEdge[0]
  if (tip === undefined || startLeft === undefined) return

  ctx.beginPath()
  if (mode === 'both-ends') {
    const startPt = visiblePts[0]
    if (startPt === undefined) return
    ctx.moveTo(startPt.x, startPt.y)
    for (let i = 1; i < n - 1; i += 1) {
      const lp = leftEdge[i]
      if (lp !== undefined) ctx.lineTo(lp.x, lp.y)
    }
    ctx.lineTo(tip.x, tip.y)
    for (let i = n - 2; i >= 1; i -= 1) {
      const rp = rightEdge[i]
      if (rp !== undefined) ctx.lineTo(rp.x, rp.y)
    }
  } else {
    ctx.moveTo(startLeft.x, startLeft.y)
    for (let i = 1; i < n - 1; i += 1) {
      const lp = leftEdge[i]
      if (lp !== undefined) ctx.lineTo(lp.x, lp.y)
    }
    ctx.lineTo(tip.x, tip.y)
    for (let i = n - 2; i >= 0; i -= 1) {
      const rp = rightEdge[i]
      if (rp !== undefined) ctx.lineTo(rp.x, rp.y)
    }
  }
  ctx.closePath()
  ctx.fill()
}

function traceClosedPolygon(ctx: ShatterCrackCanvasContext, verts: readonly Point2D[]): boolean {
  const first = verts[0]
  if (first === undefined || verts.length < 3) return false
  ctx.beginPath()
  ctx.moveTo(first.x, first.y)
  for (let i = 1; i < verts.length; i += 1) {
    const pt = verts[i]
    if (pt !== undefined) ctx.lineTo(pt.x, pt.y)
  }
  ctx.closePath()
  return true
}

/**
 * 将钢化玻璃碎裂的闪环、折射切面、三遍零宽渐细裂纹楔形、锯齿结晶撞击核与飞溅碎片绘制至 2D 上下文。
 * @param ctx 2D 渲染上下文。
 * @param state 碎裂几何与粒子状态。
 * @param elapsed 距离撞击已过去的时间（ms）。
 * @param webAlpha 整体不透明度（含自然淡出与哄好消散系数）。
 */
export function renderShatterWeb(
  ctx: ShatterRenderCanvasContext,
  state: ShatterWebState,
  elapsed: number,
  webAlpha: number,
): void {
  const spreadRatio = clamp(elapsed / SHATTER_SPREAD_MS, 0.16, 1)
  const clipRadius = state.maxRadius * spreadRatio

  // 1. 0–220ms 中心冲击闪环与折射星芒
  if (elapsed <= SHATTER_FLASH_MS) {
    const flashT = elapsed / SHATTER_FLASH_MS
    const flashAlpha = (1 - flashT) * 0.72 * webAlpha
    ctx.save()
    ctx.beginPath()
    ctx.arc(state.cx, state.cy, 14 + flashT * (state.maxRadius * 0.78), 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(186, 230, 253, ${flashAlpha.toFixed(3)})`
    ctx.lineWidth = Math.max(1.2, (1 - flashT) * 5.2)
    ctx.stroke()
    if (typeof ctx.createRadialGradient === 'function') {
      const glowR = state.maxRadius * 0.48 * (0.34 + flashT)
      const grad = ctx.createRadialGradient(state.cx, state.cy, 0, state.cx, state.cy, glowR)
      grad.addColorStop(0, `rgba(255, 255, 255, ${(flashAlpha * 0.88).toFixed(3)})`)
      grad.addColorStop(0.45, `rgba(186, 230, 253, ${(flashAlpha * 0.42).toFixed(3)})`)
      grad.addColorStop(1, 'rgba(186, 230, 253, 0)')
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(state.cx, state.cy, glowR, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  // 2. 5–6 块半透明三角 / 四边形折射玻璃切面（斜向中性灰→纯白渐变，浅暗双背景均通透立体）
  const facetReveal = clamp((spreadRatio - 0.14) / 0.45, 0, 1) * webAlpha
  if (facetReveal > 0.01) {
    ctx.save()
    for (const facet of state.facets) {
      if (!traceClosedPolygon(ctx, facet.verts)) continue
      if (typeof ctx.createLinearGradient === 'function') {
        const grad = ctx.createLinearGradient(
          facet.gradStart.x,
          facet.gradStart.y,
          facet.gradEnd.x,
          facet.gradEnd.y,
        )
        grad.addColorStop(0, `rgba(88, 88, 94, ${(0.13 * facetReveal).toFixed(3)})`)
        grad.addColorStop(0.52, `rgba(186, 230, 253, ${(0.1 * facetReveal).toFixed(3)})`)
        grad.addColorStop(1, `rgba(255, 255, 255, ${(0.4 * facetReveal).toFixed(3)})`)
        ctx.fillStyle = grad
      } else {
        ctx.fillStyle = `rgba(186, 230, 253, ${(0.16 * facetReveal).toFixed(3)})`
      }
      ctx.fill()
    }
    ctx.restore()
  }

  // 3. 三遍闭合填充零宽尖端楔形裂纹：冷暗石板阴影 + 冰蓝折射倒角 + 居中锐白高光脊线
  const drawCrackPass = (
    fillStyle: string,
    rayWidth: number,
    forkWidth: number,
    chordWidth: number,
    offsetX: number,
    offsetY: number,
  ): void => {
    ctx.save()
    ctx.translate(offsetX, offsetY)
    ctx.fillStyle = fillStyle
    for (const ray of state.rays) {
      drawTaperedCrackWedge(ctx, ray, state.cx, state.cy, clipRadius, rayWidth, 'to-tip')
    }
    for (const fork of state.forks) {
      drawTaperedCrackWedge(ctx, fork, state.cx, state.cy, clipRadius, forkWidth, 'to-tip')
    }
    for (const chord of state.microChords) {
      drawTaperedCrackWedge(ctx, chord, state.cx, state.cy, clipRadius, chordWidth, 'both-ends')
    }
    ctx.restore()
  }

  drawCrackPass(`rgba(31, 31, 35, ${(0.38 * webAlpha).toFixed(3)})`, 2.45, 1.28, 0.98, 0.7, 0.7)
  drawCrackPass(`rgba(96, 165, 250, ${(0.45 * webAlpha).toFixed(3)})`, 2.25, 1.16, 0.88, -0.45, -0.45)
  drawCrackPass(`rgba(255, 255, 255, ${(0.92 * webAlpha).toFixed(3)})`, 1.6, 0.84, 0.62, 0, 0)

  // 4. 不规则锯齿多边形结晶撞击核（替代圆圈，在浅白与深暗背景上都具有明确碎晶实体感）
  ctx.save()
  ctx.translate(0.65, 0.65)
  if (traceClosedPolygon(ctx, state.craterCore)) {
    ctx.fillStyle = `rgba(31, 31, 35, ${(0.32 * webAlpha).toFixed(3)})`
    ctx.fill()
  }
  ctx.restore()

  ctx.save()
  if (traceClosedPolygon(ctx, state.craterCore)) {
    if (typeof ctx.createLinearGradient === 'function') {
      const craterGrad = ctx.createLinearGradient(
        state.cx - 10,
        state.cy - 10,
        state.cx + 10,
        state.cy + 10,
      )
      craterGrad.addColorStop(0, `rgba(88, 88, 94, ${(0.28 * webAlpha).toFixed(3)})`)
      craterGrad.addColorStop(0.48, `rgba(186, 230, 253, ${(0.58 * webAlpha).toFixed(3)})`)
      craterGrad.addColorStop(1, `rgba(255, 255, 255, ${(0.88 * webAlpha).toFixed(3)})`)
      ctx.fillStyle = craterGrad
    } else {
      ctx.fillStyle = `rgba(224, 242, 254, ${(0.55 * webAlpha).toFixed(3)})`
    }
    ctx.fill()
    ctx.lineJoin = 'miter'
    ctx.strokeStyle = `rgba(255, 255, 255, ${(0.9 * webAlpha).toFixed(3)})`
    ctx.lineWidth = 0.95
    ctx.stroke()
  }
  if (traceClosedPolygon(ctx, state.craterInner)) {
    ctx.fillStyle = `rgba(255, 255, 255, ${(0.94 * webAlpha).toFixed(3)})`
    ctx.fill()
    ctx.strokeStyle = `rgba(31, 31, 35, ${(0.34 * webAlpha).toFixed(3)})`
    ctx.lineWidth = 0.75
    ctx.stroke()
  }
  ctx.restore()

  // 5. 24 片尖锐玻璃碎片重力自旋飞溅（冷暗石板轮廓 + 冰蓝玻璃体 + 亮白锐脊高光）
  if (elapsed < SHARD_TTL_MS) {
    const shardT = elapsed / SHARD_TTL_MS
    const shardFade = shardT < 0.68 ? 1 : 1 - (shardT - 0.68) / 0.32
    for (const shard of state.shards) {
      const v0 = shard.verts[0]
      const v1 = shard.verts[1]
      const vLast = shard.verts[shard.verts.length - 1]
      const alpha = shard.opacity * shardFade * webAlpha
      if (v0 === undefined || alpha <= 0.01) continue
      ctx.save()
      ctx.translate(shard.x, shard.y)
      ctx.rotate(shard.angle)
      if (traceClosedPolygon(ctx, shard.verts)) {
        ctx.fillStyle = `rgba(186, 230, 253, ${(alpha * 0.42).toFixed(3)})`
        ctx.fill()
        ctx.lineJoin = 'miter'
        ctx.strokeStyle = `rgba(31, 31, 35, ${(alpha * 0.28).toFixed(3)})`
        ctx.lineWidth = 1.0
        ctx.stroke()
      }
      if (v1 !== undefined && vLast !== undefined) {
        ctx.beginPath()
        ctx.moveTo(v1.x, v1.y)
        ctx.lineTo(v0.x, v0.y)
        ctx.lineTo(vLast.x, vLast.y)
        ctx.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.92).toFixed(3)})`
        ctx.lineWidth = 0.95
        ctx.stroke()
      }
      ctx.restore()
    }
  }
}

type AudioContextCtor = typeof AudioContext

function isAudioContextCtor(value: unknown): value is AudioContextCtor {
  return typeof value === 'function'
}

function resolveAudioContextCtor(view: Window): AudioContextCtor | undefined {
  const candidate: unknown = Reflect.get(view, 'AudioContext') ?? Reflect.get(view, 'webkitAudioContext')
  return isAudioContextCtor(candidate) ? candidate : undefined
}

/**
 * 创建网页端桌宠全视口第四面墙舞台特效与碎屏音效控制器。
 * @returns 可安全在浏览器与 jsdom 下运行的特效句柄。
 */
export function createWebPetStageFx(): WebPetStageFxHandle {
  const doc = document
  const view = doc.defaultView ?? window

  const layer = doc.createElement('div')
  layer.className = 'avenlo-web-pet-fx-layer'
  layer.dataset.avenloPetFx = 'true'
  layer.style.pointerEvents = 'none'
  layer.setAttribute('aria-hidden', 'true')

  const canvas = doc.createElement('canvas')
  canvas.className = 'avenlo-web-pet-fx-canvas'
  canvas.style.pointerEvents = 'none'
  layer.appendChild(canvas)
  doc.body.appendChild(layer)

  let disposed = false
  let rafId: number | undefined
  let fallbackClearTimer: ReturnType<typeof setTimeout> | undefined
  let shatterState: ShatterWebState | undefined
  let slingshotState: WebPetSlingshotLineInput | undefined
  let lastFrameAt = 0
  let canvasDirty = false
  let audioCtx: AudioContext | undefined
  let ctx2dProbeFailed = false
  let emoteSeed = 1
  const activeNodes = new Set<ActiveFxNode>()
  const staggerTimers = new Set<ReturnType<typeof setTimeout>>()

  const nowMs = (): number => (
    typeof view.performance.now === 'function' ? view.performance.now() : Date.now()
  )

  const prefersReducedMotion = (): boolean => (
    typeof view.matchMedia === 'function'
    && view.matchMedia('(prefers-reduced-motion: reduce)').matches
  )

  const get2dContext = (): CanvasRenderingContext2D | null => {
    if (ctx2dProbeFailed) return null
    if (typeof view.navigator.userAgent === 'string' && /jsdom/iu.test(view.navigator.userAgent)) {
      ctx2dProbeFailed = true
      return null
    }
    const getContextMethod: unknown = Reflect.get(canvas, 'getContext')
    if (typeof getContextMethod !== 'function') {
      ctx2dProbeFailed = true
      return null
    }
    // 跳过未原生实现 Canvas 2D 的测试环境，避免 jsdom 输出冗余未实现日志。
    if (
      Reflect.get(globalThis, '__vitest_worker__') !== undefined
      && !/\[native code\]/u.test(Function.prototype.toString.call(getContextMethod))
    ) {
      ctx2dProbeFailed = true
      return null
    }
    try {
      const ctx = canvas.getContext('2d')
      if (ctx === null) ctx2dProbeFailed = true
      return ctx
    } catch {
      ctx2dProbeFailed = true
      return null
    }
  }

  const syncCanvasSize = (ctx: CanvasRenderingContext2D): { width: number; height: number } => {
    const width = Math.max(1, view.innerWidth || 1280)
    const height = Math.max(1, view.innerHeight || 720)
    const rawDpr = clamp(view.devicePixelRatio || 1, 1, 2)
    const maxScaleForBudget = Math.sqrt(MAX_CANVAS_PIXELS / (width * height))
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

  const removeActiveNode = (entry: ActiveFxNode): void => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    activeNodes.delete(entry)
    entry.el.remove()
  }

  const trackFxNode = (el: HTMLDivElement, ttlMs: number): void => {
    while (activeNodes.size >= MAX_ACTIVE_FX_NODES) {
      const oldest = activeNodes.values().next().value
      if (oldest === undefined) break
      removeActiveNode(oldest)
    }
    const entry: ActiveFxNode = { el, timer: undefined }
    const cleanup = (): void => { removeActiveNode(entry) }
    el.addEventListener('animationend', cleanup, { once: true })
    entry.timer = setTimeout(cleanup, ttlMs)
    activeNodes.add(entry)
    layer.appendChild(el)
  }

  const clearFallbackTimer = (): void => {
    if (fallbackClearTimer !== undefined) {
      clearTimeout(fallbackClearTimer)
      fallbackClearTimer = undefined
    }
  }

  const computeWebAlpha = (state: ShatterWebState, now: number): number => {
    const elapsed = Math.max(0, now - state.impactAt)
    if (state.sootheFadeStartAt !== undefined) {
      const t = Math.max(0, now - state.sootheFadeStartAt) / Math.max(1, state.sootheFadeMs ?? SHATTER_SOOTHE_MS)
      if (t >= 1) return 0
      return clamp(1 - t * t, 0, 1)
    }
    if (elapsed > state.holdMs) {
      const t = (elapsed - state.holdMs) / Math.max(1, state.fadeOutMs)
      if (t >= 1) return 0
      return clamp(1 - t * t, 0, 1)
    }
    return 1
  }

  const drawSlingshotLine = (ctx: CanvasRenderingContext2D | null): boolean => {
    if (slingshotState === undefined) {
      delete layer.dataset.fxSlingshot
      return false
    }
    const dx = slingshotState.anchorX - slingshotState.currentX
    const dy = slingshotState.anchorY - slingshotState.currentY
    const dist = Math.hypot(dx, dy)
    if (dist < 4) {
      delete layer.dataset.fxSlingshot
      return false
    }
    layer.dataset.fxSlingshot = 'true'
    if (ctx === null) return true
    const clampedPower = clamp(slingshotState.power, 0, 2.5)
    const alpha = Math.min(0.62, 0.28 + clampedPower * 0.14)
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = doc.body.hasAttribute('data-ds-dark-theme') ? '#3094ff' : '#0071e3'
    ctx.lineWidth = Math.min(3.4, 1.6 + clampedPower * 0.7)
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
    const hintLen = Math.min(92, dist * 0.48)
    const ux = dx / dist
    const uy = dy / dist
    ctx.globalAlpha = Math.min(0.54, alpha * 0.78)
    ctx.beginPath()
    ctx.moveTo(slingshotState.anchorX, slingshotState.anchorY)
    ctx.lineTo(slingshotState.anchorX + ux * hintLen, slingshotState.anchorY + uy * hintLen)
    ctx.stroke()
    ctx.restore()
    return true
  }

  const renderFrame = (): void => {
    rafId = undefined
    if (disposed || prefersReducedMotion()) {
      clearNow()
      return
    }
    const state = shatterState
    const now = nowMs()
    let webAlpha = 0
    if (state !== undefined) {
      webAlpha = computeWebAlpha(state, now)
      if (webAlpha <= 0.005) {
        shatterState = undefined
        delete layer.dataset.fxActive
      }
    } else {
      delete layer.dataset.fxActive
    }
    const activeShatter = shatterState
    const hasSlingshot = slingshotState !== undefined
    if (activeShatter === undefined && !hasSlingshot) {
      delete layer.dataset.fxSlingshot
      clearCanvas()
      return
    }
    const dtSec = lastFrameAt > 0 ? clamp((now - lastFrameAt) / 1000, 0.001, 0.05) : 1 / 60
    lastFrameAt = now
    const elapsed = activeShatter === undefined ? 0 : Math.max(0, now - activeShatter.impactAt)

    if (activeShatter !== undefined) {
      for (const shard of activeShatter.shards) {
        if (elapsed < SHARD_TTL_MS) {
          shard.vx *= Math.exp(-1.1 * dtSec)
          shard.vy += 680 * dtSec
          shard.x += shard.vx * dtSec
          shard.y += shard.vy * dtSec
          shard.angle += shard.vAngle * dtSec
        }
      }
    }

    const ctx = get2dContext()
    if (ctx !== null) {
      const { width, height } = syncCanvasSize(ctx)
      ctx.clearRect(0, 0, width, height)
      canvasDirty = true
      if (activeShatter !== undefined) {
        renderShatterWeb(ctx, activeShatter, elapsed, webAlpha)
      }
      drawSlingshotLine(ctx)
    } else {
      drawSlingshotLine(null)
    }

    if (activeShatter !== undefined && typeof view.requestAnimationFrame === 'function') {
      rafId = view.requestAnimationFrame(renderFrame)
    }
  }

  const ensureRenderLoop = (): void => {
    if (disposed || prefersReducedMotion() || (shatterState === undefined && slingshotState === undefined)) return
    const ctx = get2dContext()
    if (ctx === null) {
      drawSlingshotLine(null)
      if (shatterState === undefined) return
      clearFallbackTimer()
      const state = shatterState
      const remainingMs = state.sootheFadeStartAt !== undefined
        ? Math.max(40, state.sootheFadeMs ?? SHATTER_SOOTHE_MS)
        : state.holdMs + state.fadeOutMs
      fallbackClearTimer = setTimeout(() => {
        fallbackClearTimer = undefined
        shatterState = undefined
        delete layer.dataset.fxActive
      }, remainingMs)
      return
    }
    if (rafId === undefined && typeof view.requestAnimationFrame === 'function') {
      lastFrameAt = nowMs()
      rafId = view.requestAnimationFrame(renderFrame)
    }
  }

  const clearNow = (): void => {
    if (rafId !== undefined && typeof view.cancelAnimationFrame === 'function') {
      view.cancelAnimationFrame(rafId)
      rafId = undefined
    }
    clearFallbackTimer()
    for (const timer of staggerTimers) clearTimeout(timer)
    staggerTimers.clear()
    for (const entry of [...activeNodes]) removeActiveNode(entry)
    shatterState = undefined
    slingshotState = undefined
    delete layer.dataset.fxActive
    delete layer.dataset.fxSlingshot
    clearCanvas()
  }

  const onReducedMotionChange = (): void => {
    if (prefersReducedMotion()) clearNow()
  }
  const mediaQuery = typeof view.matchMedia === 'function' ? view.matchMedia('(prefers-reduced-motion: reduce)') : null
  mediaQuery?.addEventListener('change', onReducedMotionChange)

  const logStageAudioFallback = (scope: string, error: unknown): void => {
    if (!(error instanceof DOMException)) {
      console.debug(`[ui-avenlo-pet] ${scope}:`, error)
    }
  }

  const ensureAudioContext = (): AudioContext | undefined => {
    if (disposed) return undefined
    if (audioCtx !== undefined) {
      if (audioCtx.state === 'closed') {
        audioCtx = undefined
      } else {
        if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
          void audioCtx.resume().catch((error: unknown) => {
            logStageAudioFallback('stage fx AudioContext resume deferred', error)
          })
        }
        return audioCtx
      }
    }
    const Ctor = resolveAudioContextCtor(view)
    if (Ctor === undefined) return undefined
    try {
      audioCtx = new Ctor()
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
        void audioCtx.resume().catch((error: unknown) => {
          logStageAudioFallback('stage fx AudioContext initial resume deferred', error)
        })
      }
      return audioCtx
    } catch (error) {
      logStageAudioFallback('stage fx AudioContext creation failed', error)
      return undefined
    }
  }

  const spawnEmote = (x: number, y: number, kind: WebPetEmoteKind): void => {
    if (disposed || prefersReducedMotion()) return
    const el = doc.createElement('div')
    el.className = 'avenlo-web-pet-fx-emote'
    el.dataset.fxKind = kind
    el.setAttribute('aria-hidden', 'true')
    const drift = ((emoteSeed++ * 17) % 29) - 14
    const duration = EMOTE_BASE_DURATION_MS + ((emoteSeed * 31) % 140)
    el.style.left = `${String(Math.round(x))}px`
    el.style.top = `${String(Math.round(y))}px`
    el.style.setProperty('--fx-dx', `${String(drift)}px`)
    el.style.setProperty('--fx-dur', `${String(duration)}ms`)
    if (kind === 'anger') {
      el.appendChild(createAngerVeinSvg(doc))
    } else {
      el.textContent = EMOTE_GLYPHS[kind]
    }
    trackFxNode(el, duration + 90)
  }

  const spawnBurst = (x: number, y: number, kind: 'heart' | 'sparkle', count: number): void => {
    if (disposed || prefersReducedMotion()) return
    const total = Math.max(1, Math.min(8, Math.round(count)))
    for (let i = 0; i < total; i += 1) {
      const spreadX = (i - (total - 1) * 0.5) * 16 + (((emoteSeed + i) % 3) - 1) * 5
      const spreadY = -Math.abs(i - (total - 1) * 0.5) * 5
      const delayMs = i * 55
      if (delayMs === 0) {
        spawnEmote(x + spreadX, y + spreadY, kind)
      } else {
        const timer = setTimeout(() => {
          staggerTimers.delete(timer)
          if (!disposed) spawnEmote(x + spreadX, y + spreadY, kind)
        }, delayMs)
        staggerTimers.add(timer)
      }
    }
  }

  return {
    element: layer,

    triggerTailSlapShatter(x, y) {
      if (disposed || prefersReducedMotion()) return
      const vw = Math.max(320, view.innerWidth || 1280)
      const vh = Math.max(240, view.innerHeight || 720)
      const cx = clamp(x, 24, vw - 24)
      const cy = clamp(y, 24, vh - 24)
      shatterState = buildShatterWebState(cx, cy, vw, vh, nowMs())
      layer.dataset.fxActive = 'tail-slap'
      ensureRenderLoop()
    },

    soothe(fadeMs = SHATTER_SOOTHE_MS) {
      if (disposed || shatterState === undefined) {
        delete layer.dataset.fxActive
        clearFallbackTimer()
        return
      }
      if (shatterState.sootheFadeStartAt === undefined) {
        shatterState.sootheFadeStartAt = nowMs()
        shatterState.sootheFadeMs = Math.max(80, fadeMs)
      }
      ensureRenderLoop()
    },

    setSlingshotLine(input) {
      if (disposed || prefersReducedMotion()) {
        slingshotState = undefined
        delete layer.dataset.fxSlingshot
        return
      }
      if (input === null) {
        slingshotState = undefined
        delete layer.dataset.fxSlingshot
        if (shatterState === undefined) clearCanvas()
        else ensureRenderLoop()
        return
      }
      slingshotState = input
      ensureRenderLoop()
    },

    burstHearts(x, y, count = 4) {
      spawnBurst(x, y, 'heart', count)
    },

    burstSparkles(x, y, count = 3) {
      spawnBurst(x, y, 'sparkle', count)
    },

    spawnEmote,

    spawnTreatArc(fromX, fromY, toX, toY, treat) {
      if (disposed || prefersReducedMotion()) return
      const el = doc.createElement('div')
      el.className = 'avenlo-web-pet-fx-treat'
      el.dataset.fxTreat = treat
      el.setAttribute('aria-hidden', 'true')
      el.textContent = TREAT_GLYPHS[treat]
      if (treat === 'token') el.style.color = '#f59e0b'
      el.style.left = `${String(Math.round(fromX))}px`
      el.style.top = `${String(Math.round(fromY))}px`
      el.style.setProperty('--fx-tx', `${String(Math.round(toX - fromX))}px`)
      el.style.setProperty('--fx-ty', `${String(Math.round(toY - fromY))}px`)
      trackFxNode(el, TREAT_ARC_DURATION_MS + 90)
    },

    unlockAudio() {
      ensureAudioContext()
    },

    playShatterSound() {
      const ctx = ensureAudioContext()
      if (ctx === undefined) return
      try {
        const t0 = ctx.currentTime

        // 1. 低频三角波拍屏闷响 (145Hz -> 46Hz, 190ms)
        const thudGain = ctx.createGain()
        thudGain.gain.setValueAtTime(0.001, t0)
        thudGain.gain.linearRampToValueAtTime(0.16, t0 + 0.008)
        thudGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.19)
        thudGain.connect(ctx.destination)

        const thudOsc = ctx.createOscillator()
        thudOsc.type = 'triangle'
        thudOsc.frequency.setValueAtTime(145, t0)
        thudOsc.frequency.exponentialRampToValueAtTime(46, t0 + 0.16)
        thudOsc.connect(thudGain)
        thudOsc.start(t0)
        thudOsc.stop(t0 + 0.195)

        // 2. 短促带通裂纹噪声爆发 (1.8kHz–5.5kHz, 120ms)
        if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function' && typeof ctx.createBiquadFilter === 'function') {
          const sampleRate = ctx.sampleRate || 44_100
          const frameCount = Math.max(1, Math.floor(sampleRate * 0.12))
          const noiseBuf = ctx.createBuffer(1, frameCount, sampleRate)
          const channel = noiseBuf.getChannelData(0)
          const rng = createDeterministicRng(90125)
          for (let i = 0; i < frameCount; i += 1) {
            const env = Math.pow(1 - i / frameCount, 2.2)
            channel[i] = (rng() * 2 - 1) * env
          }
          const noiseSrc = ctx.createBufferSource()
          noiseSrc.buffer = noiseBuf
          const bandpass = ctx.createBiquadFilter()
          bandpass.type = 'bandpass'
          bandpass.frequency.setValueAtTime(3400, t0)
          bandpass.Q.setValueAtTime(0.92, t0)
          const noiseGain = ctx.createGain()
          noiseGain.gain.setValueAtTime(0.13, t0)
          noiseGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.12)
          noiseSrc.connect(bandpass)
          bandpass.connect(noiseGain)
          noiseGain.connect(ctx.destination)
          noiseSrc.start(t0)
          noiseSrc.stop(t0 + 0.125)
        }

        // 3. 4 枚微弱清脆玻璃碎片高频余音 (2200–3600Hz)
        const pingSpecs = [
          { freq: 2320, delay: 0.006, dur: 0.085, gain: 0.036 },
          { freq: 2790, delay: 0.022, dur: 0.095, gain: 0.032 },
          { freq: 3180, delay: 0.041, dur: 0.08, gain: 0.028 },
          { freq: 3520, delay: 0.058, dur: 0.09, gain: 0.024 },
        ] as const
        for (const spec of pingSpecs) {
          const pingStart = t0 + spec.delay
          const pingGain = ctx.createGain()
          pingGain.gain.setValueAtTime(0.0008, pingStart)
          pingGain.gain.linearRampToValueAtTime(spec.gain, pingStart + 0.004)
          pingGain.gain.exponentialRampToValueAtTime(0.0008, pingStart + spec.dur)
          pingGain.connect(ctx.destination)

          const pingOsc = ctx.createOscillator()
          pingOsc.type = 'sine'
          pingOsc.frequency.setValueAtTime(spec.freq, pingStart)
          pingOsc.connect(pingGain)
          pingOsc.start(pingStart)
          pingOsc.stop(pingStart + spec.dur + 0.006)
        }
      } catch (error) {
        logStageAudioFallback('stage fx tail-slap audio fallback', error)
      }
    },

    playBounceSound(speed = 600) {
      const ctx = ensureAudioContext()
      if (ctx === undefined) return
      try {
        const t0 = ctx.currentTime
        const intensity = clamp((speed - 250) / 1200, 0.25, 1)
        const gain = ctx.createGain()
        gain.gain.setValueAtTime(0.001, t0)
        gain.gain.linearRampToValueAtTime(0.05 + intensity * 0.06, t0 + 0.006)
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.12)
        gain.connect(ctx.destination)

        const osc = ctx.createOscillator()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(170 + intensity * 70, t0)
        osc.frequency.exponentialRampToValueAtTime(68, t0 + 0.11)
        osc.connect(gain)
        osc.start(t0)
        osc.stop(t0 + 0.125)
      } catch (error) {
        logStageAudioFallback('stage fx bounce audio fallback', error)
      }
    },

    spawnCatchScore(x, y, score, speed, size) {
      if (disposed) return
      const vw = Math.max(320, view.innerWidth || 1280)
      const vh = Math.max(240, view.innerHeight || 720)
      const popup = doc.createElement('div')
      popup.className = 'avenlo-web-pet-score'
      popup.dataset.petScore = String(score)
      popup.setAttribute('role', 'status')
      const val = doc.createElement('div')
      val.className = 'avenlo-web-pet-score-val'
      val.textContent = `+${String(score)}`
      const sub = doc.createElement('div')
      sub.className = 'avenlo-web-pet-score-sub'
      sub.textContent = `速度 ${String(Math.round(speed))} · 大小 ${String(Math.round(size))}`
      popup.append(val, sub)
      const left = clamp(Math.round(x - 64), 8, Math.max(8, vw - 148))
      const top = clamp(Math.round(y - 68), 8, Math.max(8, vh - 76))
      popup.style.left = `${String(left)}px`
      popup.style.top = `${String(top)}px`
      trackFxNode(popup, 2200)

      if (prefersReducedMotion()) return
      const burstRoot = doc.createElement('div')
      burstRoot.className = 'avenlo-web-pet-score-burst'
      burstRoot.setAttribute('aria-hidden', 'true')
      const colors = ['#ffb300', '#ff8f00', '#ff7043', '#f4511e', '#ffc400', '#ffd54f', '#ef5350'] as const
      const parts: { el: HTMLDivElement; vx: number; vy: number; t0: number; life: number }[] = []
      const tStart = nowMs()
      for (let i = 0; i < 20; i += 1) {
        const angle = (Math.PI * 2 * i) / 20 + (((emoteSeed + i * 13) % 7) - 3) * 0.08
        const pSpeed = 140 + (((emoteSeed + i * 29) % 10) / 10) * 300
        const radius = 3 + ((i % 4) + 0.5)
        const el = doc.createElement('div')
        el.className = 'avenlo-web-pet-score-particle'
        el.style.left = `${String(Math.round(x))}px`
        el.style.top = `${String(Math.round(y))}px`
        el.style.width = `${String(radius * 2)}px`
        el.style.height = `${String(radius * 2)}px`
        el.style.background = colors[i % colors.length] ?? '#ffb300'
        burstRoot.appendChild(el)
        parts.push({
          el,
          vx: Math.cos(angle) * pSpeed,
          vy: Math.sin(angle) * pSpeed - 85,
          t0: tStart,
          life: 520 + (i % 5) * 80,
        })
      }
      emoteSeed += 1
      trackFxNode(burstRoot, 960)
      if (typeof view.requestAnimationFrame === 'function') {
        const stepBurst = (): void => {
          if (disposed || !burstRoot.isConnected) return
          const now = nowMs()
          let alive = false
          for (const part of parts) {
            const elapsedSec = (now - part.t0) / 1000
            const ratio = (now - part.t0) / part.life
            if (ratio >= 1) {
              part.el.style.opacity = '0'
              continue
            }
            alive = true
            const px = part.vx * elapsedSec
            const py = part.vy * elapsedSec + 0.5 * 700 * elapsedSec * elapsedSec
            part.el.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px)`
            part.el.style.opacity = Math.max(0, 1 - ratio).toFixed(3)
          }
          if (alive) view.requestAnimationFrame(stepBurst)
        }
        view.requestAnimationFrame(stepBurst)
      }
    },

    clearNow,

    dispose() {
      if (disposed) return
      disposed = true
      mediaQuery?.removeEventListener('change', onReducedMotionChange)
      clearNow()
      layer.remove()
      if (audioCtx !== undefined) {
        const closing = audioCtx
        audioCtx = undefined
        if (typeof closing.close === 'function') {
          void closing.close().catch((error: unknown) => {
            logStageAudioFallback('stage fx AudioContext close failed', error)
          })
        }
      }
    },
  }
}
