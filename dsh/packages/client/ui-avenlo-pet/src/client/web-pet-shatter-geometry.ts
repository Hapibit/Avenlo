/**
 * Deterministic tempered-glass shatter geometry generator extracted from `web-pet-stage-fx.ts`
 * so the stage FX runtime stays cleanly below the file-size ratchet ceiling.
 */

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

const SHATTER_HOLD_MS = 4600
const SHATTER_FADE_MS = 700

/** Clamp a finite number to `[min, max]`, falling back to `min` for non-finite values. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

/** Deterministic 32-bit LCG pseudo-random generator for reproducible stage FX geometry. */
export function createDeterministicRng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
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
