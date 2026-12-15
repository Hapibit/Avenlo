/** 60 FPS Retina HTML5 2D Canvas organic fluid & Siri-wave voice orb renderer. */
import type * as React from 'react'
import { useEffect, useRef } from 'react'

export type FluidOrbPhase = 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'error' | 'idle'

export interface FluidVoiceOrbProps {
  phase: FluidOrbPhase
  energy?: number
  size?: number
  className?: string
}

interface Palette {
  coreInner: string
  coreOuter: string
  halo: string
  lobeA: string
  lobeB: string
  lobeC: string
  wave1: string
  wave2: string
  wave3: string
  rim: string
}

type OrbPaletteMap = Record<'listening' | 'speaking' | 'working' | 'muted' | 'error', Palette>

const DARK_PALETTES: OrbPaletteMap = {
  listening: {
    coreInner: '#0c2448',
    coreOuter: '#061024',
    halo: 'rgba(14, 165, 233, 0.36)',
    lobeA: 'rgba(56, 189, 248, 0.88)',
    lobeB: 'rgba(45, 212, 191, 0.72)',
    lobeC: 'rgba(99, 102, 241, 0.78)',
    wave1: 'rgba(125, 211, 252, 0.88)',
    wave2: 'rgba(45, 212, 191, 0.70)',
    wave3: 'rgba(165, 180, 252, 0.62)',
    rim: 'rgba(186, 230, 253, 0.78)',
  },
  speaking: {
    coreInner: '#0a2a3c',
    coreOuter: '#051322',
    halo: 'rgba(20, 184, 166, 0.44)',
    lobeA: 'rgba(45, 212, 191, 0.95)',
    lobeB: 'rgba(56, 189, 248, 0.90)',
    lobeC: 'rgba(167, 139, 250, 0.82)',
    wave1: 'rgba(153, 246, 228, 0.95)',
    wave2: 'rgba(56, 189, 248, 0.85)',
    wave3: 'rgba(196, 181, 253, 0.78)',
    rim: 'rgba(204, 251, 241, 0.86)',
  },
  working: {
    coreInner: '#131d47',
    coreOuter: '#070c24',
    halo: 'rgba(99, 102, 241, 0.38)',
    lobeA: 'rgba(96, 165, 250, 0.88)',
    lobeB: 'rgba(129, 140, 248, 0.86)',
    lobeC: 'rgba(56, 189, 248, 0.76)',
    wave1: 'rgba(147, 197, 253, 0.88)',
    wave2: 'rgba(165, 180, 252, 0.76)',
    wave3: 'rgba(56, 189, 248, 0.68)',
    rim: 'rgba(199, 210, 254, 0.80)',
  },
  muted: {
    coreInner: '#1e293b',
    coreOuter: '#0f172a',
    halo: 'rgba(100, 116, 139, 0.20)',
    lobeA: 'rgba(148, 163, 184, 0.42)',
    lobeB: 'rgba(100, 116, 139, 0.36)',
    lobeC: 'rgba(71, 85, 105, 0.34)',
    wave1: 'rgba(203, 213, 225, 0.42)',
    wave2: 'rgba(148, 163, 184, 0.30)',
    wave3: 'rgba(100, 116, 139, 0.25)',
    rim: 'rgba(226, 232, 240, 0.45)',
  },
  error: {
    coreInner: '#3b0d1e',
    coreOuter: '#1c0610',
    halo: 'rgba(244, 63, 94, 0.34)',
    lobeA: 'rgba(251, 113, 133, 0.86)',
    lobeB: 'rgba(249, 115, 22, 0.70)',
    lobeC: 'rgba(225, 29, 72, 0.76)',
    wave1: 'rgba(253, 164, 175, 0.85)',
    wave2: 'rgba(251, 146, 60, 0.68)',
    wave3: 'rgba(244, 63, 94, 0.62)',
    rim: 'rgba(254, 205, 211, 0.75)',
  },
}

const LIGHT_PALETTES: OrbPaletteMap = {
  listening: {
    coreInner: '#1e64e8',
    coreOuter: '#0e3a8a',
    halo: 'rgba(59, 130, 246, 0.24)',
    lobeA: 'rgba(96, 165, 250, 0.90)',
    lobeB: 'rgba(45, 212, 191, 0.78)',
    lobeC: 'rgba(129, 140, 248, 0.80)',
    wave1: 'rgba(191, 219, 254, 0.92)',
    wave2: 'rgba(56, 189, 248, 0.72)',
    wave3: 'rgba(199, 210, 254, 0.68)',
    rim: 'rgba(37, 99, 235, 0.56)',
  },
  speaking: {
    coreInner: '#0d9488',
    coreOuter: '#0f4c5c',
    halo: 'rgba(20, 184, 166, 0.28)',
    lobeA: 'rgba(94, 234, 212, 0.94)',
    lobeB: 'rgba(56, 189, 248, 0.88)',
    lobeC: 'rgba(167, 139, 250, 0.82)',
    wave1: 'rgba(204, 251, 241, 0.95)',
    wave2: 'rgba(94, 234, 212, 0.80)',
    wave3: 'rgba(221, 214, 254, 0.75)',
    rim: 'rgba(13, 148, 136, 0.58)',
  },
  working: {
    coreInner: '#4338ca',
    coreOuter: '#1e1b4b',
    halo: 'rgba(99, 102, 241, 0.26)',
    lobeA: 'rgba(129, 140, 248, 0.90)',
    lobeB: 'rgba(96, 165, 250, 0.86)',
    lobeC: 'rgba(56, 189, 248, 0.78)',
    wave1: 'rgba(199, 210, 254, 0.92)',
    wave2: 'rgba(147, 197, 253, 0.78)',
    wave3: 'rgba(125, 211, 252, 0.70)',
    rim: 'rgba(79, 70, 229, 0.56)',
  },
  muted: {
    coreInner: '#64748b',
    coreOuter: '#475569',
    halo: 'rgba(100, 116, 139, 0.16)',
    lobeA: 'rgba(203, 213, 225, 0.48)',
    lobeB: 'rgba(148, 163, 184, 0.40)',
    lobeC: 'rgba(100, 116, 139, 0.36)',
    wave1: 'rgba(241, 245, 249, 0.56)',
    wave2: 'rgba(203, 213, 225, 0.42)',
    wave3: 'rgba(148, 163, 184, 0.34)',
    rim: 'rgba(100, 116, 139, 0.48)',
  },
  error: {
    coreInner: '#be123c',
    coreOuter: '#7f1d1d',
    halo: 'rgba(244, 63, 94, 0.24)',
    lobeA: 'rgba(251, 113, 133, 0.88)',
    lobeB: 'rgba(251, 146, 60, 0.74)',
    lobeC: 'rgba(244, 63, 94, 0.78)',
    wave1: 'rgba(254, 205, 211, 0.90)',
    wave2: 'rgba(253, 186, 116, 0.72)',
    wave3: 'rgba(251, 113, 133, 0.66)',
    rim: 'rgba(225, 29, 72, 0.56)',
  },
}

/** 检测当前宿主是否处于深色主题（优先 `data-ds-dark-theme`，回退系统配色）。 */
export function isDarkVoiceTheme(): boolean {
  if (typeof document !== 'undefined') {
    const body = document.body as HTMLElement | null
    const root = document.documentElement as HTMLElement | null
    if (body?.hasAttribute('data-ds-dark-theme') === true || root?.hasAttribute('data-ds-dark-theme') === true) {
      return true
    }
    if (root?.dataset.dsThemeSource === 'light') {
      return false
    }
  }
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches
}

/** 按状态与明暗主题选择声波光球配色。 */
export function selectOrbPalette(phase: FluidOrbPhase, dark = isDarkVoiceTheme()): Palette {
  const palettes = dark ? DARK_PALETTES : LIGHT_PALETTES
  if (phase === 'speaking') return palettes.speaking
  if (phase === 'connecting' || phase === 'working') return palettes.working
  if (phase === 'muted') return palettes.muted
  if (phase === 'error') return palettes.error
  return palettes.listening
}

function drawHarmonicWaveRing(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  baseRadius: number,
  amp: number,
  time: number,
  freqA: number,
  freqB: number,
  stroke: string,
  lineWidth: number,
  steps: number,
): void {
  ctx.beginPath()
  for (let index = 0; index <= steps; index += 1) {
    const theta = (index / steps) * Math.PI * 2
    const w1 = Math.sin(theta * freqA + time * 2.1)
    const w2 = Math.cos(theta * freqB - time * 1.65)
    const w3 = Math.sin(theta * 2 - time * 0.9)
    const r = baseRadius + amp * (0.52 * w1 + 0.33 * w2 + 0.15 * w3)
    const x = cx + Math.cos(theta) * r
    const y = cy + Math.sin(theta) * r
    if (index === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.closePath()
  ctx.strokeStyle = stroke
  ctx.lineWidth = lineWidth
  ctx.stroke()
}

/** Render a continuous 60 FPS organic liquid-plasma voice orb on HTML5 Canvas. */
export function FluidVoiceOrb({
  phase,
  energy = 0,
  size = 104,
  className,
}: FluidVoiceOrbProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stateRef = useRef({ phase, energy })
  stateRef.current = { phase, energy }
  const reducedRedrawRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return
    const canvas = canvasRef.current
    if (!canvas) return
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
    } catch {
      ctx = null
    }
    if (!ctx) return

    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches

    let rafId = 0
    let smoothed = 0
    let hasRendered = false
    let pendingReducedRedraw = false
    let darkTheme = isDarkVoiceTheme()
    const startAt = performance.now()
    const harmonicSteps = size <= 28 ? 32 : 96
    const isHidden = (): boolean => typeof document !== 'undefined' && document.hidden

    const scheduleNext = (): void => {
      if (rafId !== 0 || isHidden()) return
      if (reducedMotion && hasRendered) return
      rafId = window.requestAnimationFrame(renderFrame)
    }

    const requestReducedRedraw = (): void => {
      if (!reducedMotion || !hasRendered) return
      if (isHidden()) {
        pendingReducedRedraw = true
        return
      }
      if (rafId !== 0) return
      pendingReducedRedraw = false
      rafId = window.requestAnimationFrame(renderFrame)
    }
    reducedRedrawRef.current = requestReducedRedraw

    const renderFrame = (now: number): void => {
      rafId = 0
      if (isHidden()) return
      hasRendered = true
      const { phase: curPhase, energy: rawEnergy } = stateRef.current
      const dpr = Math.min(2.5, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)
      const targetPx = Math.round(size * dpr)
      if (canvas.width !== targetPx || canvas.height !== targetPx) {
        canvas.width = targetPx
        canvas.height = targetPx
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, size, size)

      const t = reducedMotion ? 1.2 : (now - startAt) / 1000
      let targetEnergy = Math.min(1, Math.max(0, rawEnergy))
      if (!reducedMotion && targetEnergy < 0.02) {
        if (curPhase === 'listening') {
          targetEnergy = 0.12 + 0.1 * Math.sin(t * 1.9) + 0.05 * Math.cos(t * 3.3)
        } else if (curPhase === 'speaking') {
          targetEnergy = 0.25 + 0.22 * Math.sin(t * 4.1)
        } else if (curPhase === 'connecting' || curPhase === 'working') {
          targetEnergy = 0.22 + 0.14 * Math.sin(t * 3.2)
        }
      }
      smoothed = reducedMotion ? targetEnergy : smoothed + (targetEnergy - smoothed) * 0.14

      const palette = selectOrbPalette(curPhase, darkTheme)
      const cx = size / 2
      const cy = size / 2
      const sphereR = size * 0.36 * (1 + smoothed * 0.08)

      const haloR = size * (0.48 + smoothed * 0.04)
      const outerHalo = ctx.createRadialGradient(cx, cy, sphereR * 0.55, cx, cy, haloR)
      outerHalo.addColorStop(0, palette.halo)
      outerHalo.addColorStop(1, 'rgba(0, 0, 0, 0)')
      ctx.fillStyle = outerHalo
      ctx.beginPath()
      ctx.arc(cx, cy, haloR, 0, Math.PI * 2)
      ctx.fill()

      const rippleAmp = curPhase === 'muted' ? 0.5 : 1.5 + smoothed * 5.2
      drawHarmonicWaveRing(
        ctx,
        cx,
        cy,
        sphereR * (1.12 + smoothed * 0.06),
        rippleAmp,
        t * (curPhase === 'speaking' ? 1.55 : 0.95),
        3,
        5,
        palette.wave2,
        1.15,
        harmonicSteps,
      )

      ctx.save()
      ctx.beginPath()
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2)
      ctx.clip()

      const bgGrad = ctx.createRadialGradient(
        cx - sphereR * 0.22,
        cy - sphereR * 0.26,
        sphereR * 0.08,
        cx,
        cy,
        sphereR,
      )
      bgGrad.addColorStop(0, palette.coreInner)
      bgGrad.addColorStop(1, palette.coreOuter)
      ctx.fillStyle = bgGrad
      ctx.fillRect(cx - sphereR, cy - sphereR, sphereR * 2, sphereR * 2)

      ctx.globalCompositeOperation = 'screen'
      const speed = curPhase === 'muted' ? 0.25 : curPhase === 'speaking' ? 1.65 : 1.0
      const lobes: readonly [string, number, number, number][] = [
        [palette.lobeA, Math.cos(t * 1.15 * speed) * 0.38, Math.sin(t * 0.92 * speed) * 0.34, 0.82 + smoothed * 0.25],
        [palette.lobeB, Math.sin(-t * 0.88 * speed + 1.4) * 0.42, Math.cos(t * 1.28 * speed) * 0.36, 0.76 + smoothed * 0.22],
        [palette.lobeC, Math.cos(t * 1.42 * speed + 2.8) * 0.32, Math.sin(-t * 1.08 * speed + 0.9) * 0.4, 0.72 + smoothed * 0.2],
      ]
      for (const [color, ox, oy, radScale] of lobes) {
        const lx = cx + ox * sphereR
        const ly = cy + oy * sphereR
        const lr = sphereR * radScale
        const grad = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr)
        grad.addColorStop(0, color)
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)')
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(lx, ly, lr, 0, Math.PI * 2)
        ctx.fill()
      }

      const innerAmp = curPhase === 'muted' ? 0.8 : 2.4 + smoothed * (sphereR * 0.26)
      drawHarmonicWaveRing(ctx, cx, cy, sphereR * 0.66, innerAmp, t * 1.35 * speed, 3, 4, palette.wave1, 1.6, harmonicSteps)
      drawHarmonicWaveRing(ctx, cx, cy, sphereR * 0.54, innerAmp * 0.85, -t * 1.15 * speed, 4, 3, palette.wave3, 1.3, harmonicSteps)

      const coreGlowR = sphereR * (0.34 + smoothed * 0.22)
      const coreGlow = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreGlowR)
      coreGlow.addColorStop(0, curPhase === 'muted' ? 'rgba(226, 232, 240, 0.22)' : 'rgba(240, 249, 255, 0.72)')
      coreGlow.addColorStop(1, 'rgba(255, 255, 255, 0)')
      ctx.fillStyle = coreGlow
      ctx.beginPath()
      ctx.arc(cx, cy, coreGlowR, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalCompositeOperation = 'source-over'
      const spec = ctx.createRadialGradient(
        cx - sphereR * 0.36,
        cy - sphereR * 0.38,
        0,
        cx - sphereR * 0.32,
        cy - sphereR * 0.34,
        sphereR * 0.62,
      )
      spec.addColorStop(0, 'rgba(255, 255, 255, 0.52)')
      spec.addColorStop(0.5, 'rgba(255, 255, 255, 0.10)')
      spec.addColorStop(1, 'rgba(255, 255, 255, 0)')
      ctx.fillStyle = spec
      ctx.beginPath()
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2)
      ctx.fill()

      ctx.restore()

      ctx.beginPath()
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2)
      ctx.strokeStyle = palette.rim
      ctx.lineWidth = 1.15
      ctx.stroke()

      if ((curPhase === 'connecting' || curPhase === 'working') && !reducedMotion) {
        ctx.beginPath()
        const startAngle = t * 2.8
        ctx.arc(cx, cy, sphereR * 1.13, startAngle, startAngle + Math.PI * 0.68)
        ctx.strokeStyle = palette.rim
        ctx.lineWidth = 1.85
        ctx.lineCap = 'round'
        ctx.stroke()
      }

      if (!reducedMotion) scheduleNext()
    }

    const onVisibilityChange = (): void => {
      if (isHidden()) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId)
          rafId = 0
        }
        return
      }
      if (reducedMotion && pendingReducedRedraw) {
        requestReducedRedraw()
        return
      }
      scheduleNext()
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    const themeObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined'
      ? new MutationObserver(() => {
        darkTheme = isDarkVoiceTheme()
        if (reducedMotion) requestReducedRedraw()
      })
      : undefined
    if (themeObserver !== undefined && typeof document !== 'undefined') {
      const observerOptions = { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-ds-theme-source'] }
      themeObserver.observe(document.body, observerOptions)
      themeObserver.observe(document.documentElement, observerOptions)
    }
    const colorSchemeQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : undefined
    const onColorSchemeChange = (): void => {
      darkTheme = isDarkVoiceTheme()
      if (reducedMotion) requestReducedRedraw()
    }
    if (colorSchemeQuery !== undefined && typeof colorSchemeQuery.addEventListener === 'function') {
      colorSchemeQuery.addEventListener('change', onColorSchemeChange)
    }
    scheduleNext()
    return () => {
      reducedRedrawRef.current = undefined
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      themeObserver?.disconnect()
      if (colorSchemeQuery !== undefined && typeof colorSchemeQuery.removeEventListener === 'function') {
        colorSchemeQuery.removeEventListener('change', onColorSchemeChange)
      }
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
    }
  }, [size])

  useEffect(() => {
    reducedRedrawRef.current?.()
  }, [phase, energy])

  return (
    <canvas
      ref={canvasRef}
      className={className}
      style={{ width: `${String(size)}px`, height: `${String(size)}px`, display: 'block', pointerEvents: 'none' }}
    />
  )
}
