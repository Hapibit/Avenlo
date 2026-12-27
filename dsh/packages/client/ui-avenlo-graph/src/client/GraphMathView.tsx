import { useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  computeDistributionSamples,
  numericalDerivative,
  projectSurface3D,
  sampleFunction2D,
  simpsonIntegral,
  type MathPlotSpec,
} from './math-plot-core.ts'
import { MathInlineText } from './MathInlineText.tsx'
import { getMathViewLabels } from './view-labels.ts'
import css from './GraphMathView.module.css'

const VIEW_W = 284
const VIEW_H = 186
const DEFAULT_PALETTE = ['var(--math-curve-a)', 'var(--math-curve-b)', 'var(--math-curve-c)', 'var(--math-curve-d)']

function parseRgbLuminance(cssColor: string): number | undefined {
  const match = /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/u.exec(cssColor)
  if (match === null) return undefined
  const r = Number(match[1]) / 255
  const g = Number(match[2]) / 255
  const b = Number(match[3]) / 255
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function toSvgCoords(x: number, y: number, xRange: readonly [number, number], yRange: readonly [number, number]): [number, number] {
  const [xMin, xMax] = xRange
  const [yMin, yMax] = yRange
  const px = ((x - xMin) / (xMax - xMin)) * VIEW_W
  const py = VIEW_H - ((y - yMin) / (yMax - yMin)) * VIEW_H
  return [px, py]
}

function buildPolylinePath(
  points: readonly { readonly x: number; readonly y: number }[],
  xRange: readonly [number, number],
  yRange: readonly [number, number],
): string {
  return points.map((pt, idx) => {
    const [px, py] = toSvgCoords(pt.x, pt.y, xRange, yRange)
    return `${idx === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`
  }).join(' ')
}

function Surface3DCanvas({
  spec,
  scope,
}: {
  readonly spec: NonNullable<MathPlotSpec['surface3d']>
  readonly scope: Readonly<Record<string, number>>
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [yawDeg, setYawDeg] = useState(spec.yawDeg ?? 38)
  const [pitchDeg, setPitchDeg] = useState(spec.pitchDeg ?? 28)
  const dragRef = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null)

  const projected = useMemo(
    () => projectSurface3D({ ...spec, yawDeg, pitchDeg }, VIEW_W, VIEW_H, scope, 18),
    [spec, yawDeg, pitchDeg, scope],
  )

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    ctx.clearRect(0, 0, VIEW_W, VIEW_H)
    const computed = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(canvas)
      : undefined
    const bgLuminance = computed !== undefined ? parseRgbLuminance(computed.backgroundColor) : undefined
    const isDarkSurface = bgLuminance !== undefined && bgLuminance < 0.45
    const facetLightness = isDarkSurface ? 58 : 48
    const wireStroke = computed !== undefined && computed.color !== ''
      ? computed.color
      : 'rgba(128, 128, 128, 0.28)'
    for (const quad of projected.quads) {
      const [p0, p1, p2, p3] = quad.points
      if (!p0 || !p1 || !p2 || !p3) continue
      const hue = Math.round(220 - quad.zNorm * 195)
      ctx.beginPath()
      ctx.moveTo(p0.x, p0.y)
      ctx.lineTo(p1.x, p1.y)
      ctx.lineTo(p2.x, p2.y)
      ctx.lineTo(p3.x, p3.y)
      ctx.closePath()
      ctx.fillStyle = `hsla(${String(hue)}, 74%, ${String(facetLightness)}%, 0.78)`
      ctx.fill()
      ctx.strokeStyle = wireStroke
      ctx.lineWidth = 0.6
      ctx.stroke()
    }
  }, [projected])

  const mathLabels = getMathViewLabels()
  const zRangeText = mathLabels.surfaceZRange()
    .replace('{min}', projected.zMin.toFixed(2))
    .replace('{max}', projected.zMax.toFixed(2))
  return (
    <div>
      <canvas
        ref={canvasRef}
        width={VIEW_W}
        height={VIEW_H}
        className={`nodrag nopan ${css.canvas3d}`}
        aria-label={spec.expr}
        onPointerDown={(ev) => {
          ev.stopPropagation()
          try {
            ev.currentTarget.setPointerCapture(ev.pointerId)
          } catch (error: unknown) {
            if (!(error instanceof TypeError || (typeof DOMException !== 'undefined' && error instanceof DOMException))) {
              console.debug('[avenlo-graph] pointer capture failed:', error instanceof Error ? error.name : typeof error)
            }
          }
          dragRef.current = { x: ev.clientX, y: ev.clientY, yaw: yawDeg, pitch: pitchDeg }
        }}
        onPointerMove={(ev) => {
          const drag = dragRef.current
          if (drag === null) return
          ev.stopPropagation()
          setYawDeg(drag.yaw + (ev.clientX - drag.x) * 0.6)
          setPitchDeg(Math.max(-80, Math.min(80, drag.pitch + (ev.clientY - drag.y) * 0.5)))
        }}
        onPointerUp={() => { dragRef.current = null }}
        onPointerCancel={() => { dragRef.current = null }}
      />
      <div className={css.metaRow}>
        <span className={css.badge}>{zRangeText}</span>
        <span className={css.badge}>{mathLabels.dragOrbit3d()}</span>
      </div>
    </div>
  )
}

/**
 * Interactive zero-dependency mathematical visualization view for Graph nodes.
 * Renders 2D functions, tangent slopes, integrals, vectors/2x2 matrix warps, probability distributions, and 3D surfaces.
 */
export function GraphMathView({ spec }: { readonly spec: MathPlotSpec }): React.JSX.Element {
  const initialScope = useMemo(() => {
    const out: Record<string, number> = {}
    for (const s of spec.sliders ?? []) {
      out[s.name] = s.value
    }
    return out
  }, [spec.sliders])

  const [sliderOverrides, setSliderOverrides] = useState<{
    readonly key: MathPlotSpec['sliders']
    readonly values: Readonly<Record<string, number>>
  }>(() => ({ key: spec.sliders, values: {} }))
  const [tangentOverride, setTangentOverride] = useState<{
    readonly key: MathPlotSpec['tangent']
    readonly value: number
  } | null>(null)

  const sliderValues = useMemo<Readonly<Record<string, number>>>(
    () => (sliderOverrides.key === spec.sliders
      ? { ...initialScope, ...sliderOverrides.values }
      : initialScope),
    [initialScope, sliderOverrides, spec.sliders],
  )
  const tangentX0 = tangentOverride !== null && tangentOverride.key === spec.tangent
    ? tangentOverride.value
    : (spec.tangent?.x0 ?? 1)

  const xRange: readonly [number, number] = spec.xRange ?? (
    spec.distribution?.kind === 'binomial'
      ? [-0.5, (spec.distribution.n ?? 10) + 0.5]
      : spec.distribution?.kind === 'poisson'
        ? [-0.5, Math.max(12, Math.round((spec.distribution.lambda ?? 4) * 3))]
        : [-5, 5]
  )
  const yRange: readonly [number, number] = spec.yRange ?? (
    spec.mode === 'distribution' ? [0, 0.5] : [-3.5, 3.5]
  )

  const [xMin, xMax] = xRange
  const [yMin, yMax] = yRange
  const [originX, originY] = toSvgCoords(0, 0, xRange, yRange)

  const gridLines = useMemo(() => {
    const lines: { x1: number; y1: number; x2: number; y2: number }[] = []
    const xStep = Math.max(1, Math.round((xMax - xMin) / 8))
    const yStep = spec.mode === 'distribution' ? 0.1 : Math.max(1, Math.round((yMax - yMin) / 6))
    for (let x = Math.ceil(xMin); x <= xMax; x += xStep) {
      const [px] = toSvgCoords(x, 0, xRange, yRange)
      lines.push({ x1: px, y1: 0, x2: px, y2: VIEW_H })
    }
    for (let y = Math.ceil(yMin / yStep) * yStep; y <= yMax; y += yStep) {
      const [, py] = toSvgCoords(0, y, xRange, yRange)
      lines.push({ x1: 0, y1: py, x2: VIEW_W, y2: py })
    }
    return lines
  }, [xMin, xMax, yMin, yMax, xRange, yRange, spec.mode])

  const tangentStats = useMemo(() => {
    if (spec.tangent === undefined) return undefined
    return numericalDerivative(spec.tangent.expr, tangentX0, sliderValues)
  }, [spec.tangent, tangentX0, sliderValues])

  const integralArea = useMemo(() => {
    if (spec.integral === undefined) return undefined
    return simpsonIntegral(spec.integral.expr, spec.integral.from, spec.integral.to, 48, sliderValues)
  }, [spec.integral, sliderValues])

  const distributionOut = useMemo(() => {
    if (spec.distribution === undefined) return undefined
    return computeDistributionSamples(spec.distribution, xRange)
  }, [spec.distribution, xRange])

  const integralPolygon = useMemo(() => {
    if (spec.integral === undefined) return undefined
    const lo = Math.min(spec.integral.from, spec.integral.to)
    const hi = Math.max(spec.integral.from, spec.integral.to)
    const segs = sampleFunction2D(spec.integral.expr, lo, hi, yMin, yMax, 48, sliderValues)
    const firstSeg = segs[0]
    const head = firstSeg?.[0]
    const tail = firstSeg?.at(-1)
    if (firstSeg === undefined || head === undefined || tail === undefined || firstSeg.length < 2) return undefined
    const [sx, sy0] = toSvgCoords(head.x, 0, xRange, yRange)
    const [ex, ey0] = toSvgCoords(tail.x, 0, xRange, yRange)
    const pts = [
      `${sx.toFixed(1)},${sy0.toFixed(1)}`,
      ...firstSeg.map((p) => {
        const [px, py] = toSvgCoords(p.x, p.y, xRange, yRange)
        return `${px.toFixed(1)},${py.toFixed(1)}`
      }),
      `${ex.toFixed(1)},${ey0.toFixed(1)}`,
    ]
    return pts.join(' ')
  }, [spec.integral, xRange, yRange, yMin, yMax, sliderValues])

  const mathLabels = getMathViewLabels()
  return (
    <div className={`nodrag nopan ${css.root}`} data-avenlo-math-plot={spec.mode}>
      {spec.formula !== undefined && (
        <div className={css.formulaRow}>
          <MathInlineText text={spec.formula} />
        </div>
      )}

      {spec.mode === '3d' && spec.surface3d !== undefined ? (
        <Surface3DCanvas spec={spec.surface3d} scope={sliderValues} />
      ) : (
        <div className={css.svgWrap}>
          <svg
            viewBox={`0 0 ${String(VIEW_W)} ${String(VIEW_H)}`}
            className={css.svgCanvas}
            role="img"
            aria-label={spec.title ?? spec.formula ?? mathLabels.plotAria()}
          >
            {/* Ghost & warped 2x2 matrix grid */}
            {spec.matrix2d !== undefined && (() => {
              const [a, b, c, d] = spec.matrix2d
              const warped: React.JSX.Element[] = []
              for (let k = -3; k <= 3; k += 1) {
                const [gx1, gy1] = toSvgCoords(-3, k, xRange, yRange)
                const [gx2, gy2] = toSvgCoords(3, k, xRange, yRange)
                warped.push(<line key={`g-h-${k}`} x1={gx1} y1={gy1} x2={gx2} y2={gy2} stroke="var(--math-ghost)" strokeWidth="0.7" strokeDasharray="3 3" />)
                const [hx1, hy1] = toSvgCoords(a * -3 + b * k, c * -3 + d * k, xRange, yRange)
                const [hx2, hy2] = toSvgCoords(a * 3 + b * k, c * 3 + d * k, xRange, yRange)
                warped.push(<line key={`w-h-${k}`} x1={hx1} y1={hy1} x2={hx2} y2={hy2} stroke="var(--math-curve-a)" strokeOpacity="0.34" strokeWidth="1" />)
                const [vx1, vy1] = toSvgCoords(a * k + b * -3, c * k + d * -3, xRange, yRange)
                const [vx2, vy2] = toSvgCoords(a * k + b * 3, c * k + d * 3, xRange, yRange)
                warped.push(<line key={`w-v-${k}`} x1={vx1} y1={vy1} x2={vx2} y2={vy2} stroke="var(--math-curve-c)" strokeOpacity="0.34" strokeWidth="1" />)
              }
              return warped
            })()}

            {/* Coordinate grid & major axes */}
            {gridLines.map((line, i) => (
              <line key={i} x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} stroke="var(--math-grid)" strokeWidth="0.75" />
            ))}
            {originY >= 0 && originY <= VIEW_H && (
              <line x1={0} y1={originY} x2={VIEW_W} y2={originY} stroke="var(--math-axis)" strokeWidth="1.2" />
            )}
            {originX >= 0 && originX <= VIEW_W && (
              <line x1={originX} y1={0} x2={originX} y2={VIEW_H} stroke="var(--math-axis)" strokeWidth="1.2" />
            )}

            {/* Integral shaded region */}
            {integralPolygon !== undefined && (
              <polygon points={integralPolygon} fill={spec.integral?.color ?? 'var(--math-area)'} />
            )}

            {/* Distribution curve or discrete bars */}
            {distributionOut?.continuousPoints !== undefined && spec.distribution !== undefined && (() => {
              const pathD = buildPolylinePath(distributionOut.continuousPoints, xRange, yRange)
              const dist = spec.distribution
              const shadePts = dist.shadeFrom !== undefined && dist.shadeTo !== undefined
                ? distributionOut.continuousPoints.filter((p) => {
                  const loX = Math.min(dist.shadeFrom ?? p.x, dist.shadeTo ?? p.x)
                  const hiX = Math.max(dist.shadeFrom ?? p.x, dist.shadeTo ?? p.x)
                  return p.x >= loX && p.x <= hiX
                })
                : []
              const sHead = shadePts[0]
              const sTail = shadePts.at(-1)
              return (
                <>
                  {shadePts.length >= 2 && sHead !== undefined && sTail !== undefined && (() => {
                    const [sx, sy0] = toSvgCoords(sHead.x, 0, xRange, yRange)
                    const [ex, ey0] = toSvgCoords(sTail.x, 0, xRange, yRange)
                    const poly = [
                      `${sx.toFixed(1)},${sy0.toFixed(1)}`,
                      ...shadePts.map((p) => {
                        const [px, py] = toSvgCoords(p.x, p.y, xRange, yRange)
                        return `${px.toFixed(1)},${py.toFixed(1)}`
                      }),
                      `${ex.toFixed(1)},${ey0.toFixed(1)}`,
                    ].join(' ')
                    return <polygon points={poly} fill="var(--math-area)" />
                  })()}
                  <path d={pathD} fill="none" stroke="var(--math-curve-a)" strokeWidth="2.1" />
                </>
              )
            })()}
            {distributionOut?.bars !== undefined && distributionOut.bars.map((bar) => {
              const [px, py] = toSvgCoords(bar.x, bar.y, xRange, yRange)
              const [, basePy] = toSvgCoords(bar.x, 0, xRange, yRange)
              const dist = spec.distribution
              const inShade = dist === undefined || dist.shadeFrom === undefined || dist.shadeTo === undefined
                || (bar.x >= dist.shadeFrom && bar.x <= dist.shadeTo)
              return (
                <rect
                  key={bar.x}
                  x={px - 4}
                  y={Math.min(py, basePy)}
                  width={8}
                  height={Math.max(1, Math.abs(basePy - py))}
                  rx={1.5}
                  fill={inShade ? 'var(--math-curve-a)' : 'var(--math-ghost)'}
                  fillOpacity={inShade ? 0.78 : 0.45}
                />
              )
            })}

            {/* Euclidean geometry circles */}
            {(spec.circles ?? []).map((circle, idx) => {
              const [cx, cy] = toSvgCoords(circle.cx, circle.cy, xRange, yRange)
              const [rxPt] = toSvgCoords(circle.cx + circle.r, circle.cy, xRange, yRange)
              const rPx = Math.abs(rxPt - cx)
              return (
                <circle
                  key={idx}
                  cx={cx}
                  cy={cy}
                  r={rPx}
                  fill="none"
                  stroke={circle.color ?? DEFAULT_PALETTE[(idx + 2) % DEFAULT_PALETTE.length]}
                  strokeWidth="1.7"
                />
              )
            })}

            {/* Function curves */}
            {(spec.functions ?? []).map((fnSpec, idx) => {
              const segs = sampleFunction2D(fnSpec.expr, xMin, xMax, yMin, yMax, 140, sliderValues)
              const stroke = fnSpec.color ?? DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length]
              return segs.map((seg, segIdx) => (
                <path
                  key={`${idx}-${segIdx}`}
                  d={buildPolylinePath(seg, xRange, yRange)}
                  fill="none"
                  stroke={stroke}
                  strokeWidth="2.1"
                  strokeDasharray={fnSpec.dashed ? '5 4' : undefined}
                />
              ))
            })}

            {/* Tangent line & contact marker */}
            {spec.tangent !== undefined
              && tangentStats !== undefined
              && Number.isFinite(tangentStats.y0)
              && Number.isFinite(tangentStats.slope)
              && (() => {
                const span = (xMax - xMin) * 0.25
                const lx1 = tangentX0 - span
                const ly1 = tangentStats.y0 - tangentStats.slope * span
                const lx2 = tangentX0 + span
                const ly2 = tangentStats.y0 + tangentStats.slope * span
                const [sx1, sy1] = toSvgCoords(lx1, ly1, xRange, yRange)
                const [sx2, sy2] = toSvgCoords(lx2, ly2, xRange, yRange)
                const [ptX, ptY] = toSvgCoords(tangentX0, tangentStats.y0, xRange, yRange)
                return (
                  <>
                    <line x1={sx1} y1={sy1} x2={sx2} y2={sy2} stroke="var(--math-curve-b)" strokeWidth="1.9" />
                    <circle cx={ptX} cy={ptY} r={4} fill="var(--math-curve-b)" />
                  </>
                )
              })()}

            {/* Vector arrows */}
            {(spec.vectors ?? []).map((vec, idx) => {
              const fx = vec.fromX ?? 0
              const fy = vec.fromY ?? 0
              const [sx, sy] = toSvgCoords(fx, fy, xRange, yRange)
              const [ex, ey] = toSvgCoords(fx + vec.x, fy + vec.y, xRange, yRange)
              const color = vec.color ?? DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length]
              const angle = Math.atan2(ey - sy, ex - sx)
              const headLen = 7
              const ax1 = ex - headLen * Math.cos(angle - Math.PI / 6)
              const ay1 = ey - headLen * Math.sin(angle - Math.PI / 6)
              const ax2 = ex - headLen * Math.cos(angle + Math.PI / 6)
              const ay2 = ey - headLen * Math.sin(angle + Math.PI / 6)
              return (
                <g key={idx}>
                  <line x1={sx} y1={sy} x2={ex} y2={ey} stroke={color} strokeWidth="2.1" />
                  <polygon points={`${ex},${ey} ${ax1},${ay1} ${ax2},${ay2}`} fill={color} />
                  {vec.label !== undefined && (
                    <text x={ex + 5} y={ey - 4} fontSize="10" fontWeight="600" fill={color}>
                      {vec.label}
                    </text>
                  )}
                </g>
              )
            })}

            {/* Named geometric / key points */}
            {(spec.points ?? []).map((pt, idx) => {
              const [px, py] = toSvgCoords(pt.x, pt.y, xRange, yRange)
              const color = pt.color ?? DEFAULT_PALETTE[(idx + 1) % DEFAULT_PALETTE.length]
              return (
                <g key={idx}>
                  <circle cx={px} cy={py} r={3.5} fill={color} />
                  {pt.label !== undefined && (
                    <text x={px + 5} y={py - 4} fontSize="10" fill={color}>{pt.label}</text>
                  )}
                </g>
              )
            })}
          </svg>
        </div>
      )}

      {(tangentStats !== undefined || integralArea !== undefined || distributionOut !== undefined) && (() => {
        const tangentText = tangentStats !== undefined && Number.isFinite(tangentStats.slope)
          ? mathLabels.tangentReadout()
            .replace('{x0}', tangentX0.toFixed(2))
            .replace('{slope}', tangentStats.slope.toFixed(2))
          : undefined
        const integralText = integralArea !== undefined && Number.isFinite(integralArea)
          ? `∫=${integralArea.toFixed(3)}`
          : undefined
        const probText = distributionOut !== undefined
          ? mathLabels.probReadout().replace('{pct}', (distributionOut.shadedArea * 100).toFixed(1))
          : undefined
        return (
          <div className={css.metaRow}>
            {tangentText !== undefined && <span className={css.badge}>{tangentText}</span>}
            {integralText !== undefined && <span className={css.badge}>{integralText}</span>}
            {probText !== undefined && <span className={css.badge}>{probText}</span>}
          </div>
        )
      })()}

      {(spec.tangent !== undefined || (spec.sliders !== undefined && spec.sliders.length > 0)) && (
        <div className={css.sliders}>
          {spec.tangent !== undefined && (
            <label className={css.sliderRow}>
              <span className={css.sliderLabel}>{mathLabels.tangentVar()}</span>
              <input
                type="range"
                className={css.sliderInput}
                min={xMin + 0.5}
                max={xMax - 0.5}
                step={0.1}
                value={tangentX0}
                onChange={(ev) => { setTangentOverride({ key: spec.tangent, value: Number(ev.target.value) }) }}
              />
              <span className={css.sliderVal}>{tangentX0.toFixed(1)}</span>
            </label>
          )}
          {(spec.sliders ?? []).map(slider => (
            <label key={slider.name} className={css.sliderRow}>
              <span className={css.sliderLabel}>{slider.label ?? slider.name}</span>
              <input
                type="range"
                className={css.sliderInput}
                min={slider.min}
                max={slider.max}
                step={slider.step ?? (slider.max - slider.min) / 40}
                value={sliderValues[slider.name] ?? slider.value}
                onChange={(ev) => {
                  const nextVal = Number(ev.target.value)
                  setSliderOverrides(prev => ({
                    key: spec.sliders,
                    values: { ...(prev.key === spec.sliders ? prev.values : {}), [slider.name]: nextVal },
                  }))
                }}
              />
              <span className={css.sliderVal}>{(sliderValues[slider.name] ?? slider.value).toFixed(2)}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
