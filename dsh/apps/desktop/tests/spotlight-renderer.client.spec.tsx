// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applySpotlightViewState } from '../src/client/spotlight.ts'

const spotlightHtmlPath = existsSync(resolve(process.cwd(), 'apps/desktop/src/client/spotlight.html'))
  ? resolve(process.cwd(), 'apps/desktop/src/client/spotlight.html')
  : resolve(process.cwd(), 'src/client/spotlight.html')
const spotlightHtml = readFileSync(spotlightHtmlPath, 'utf8')

function mountSpotlightHtml(): void {
  const doc = new DOMParser().parseFromString(spotlightHtml, 'text/html')
  document.head.innerHTML = doc.head.innerHTML
  document.body.innerHTML = doc.body.innerHTML
}

describe('Ghost Spotlight renderer (client DOM & reduced-motion CSS)', () => {
  afterEach(() => {
    document.head.innerHTML = ''
    document.body.innerHTML = ''
  })

  it('renders dry-run dashed border, bullseye crosshair, click ripple, and click-through CSS with reduced-motion guard', () => {
    mountSpotlightHtml()

    // CSS guardrails: full pointer-events: none, dry_run dashed border, and prefers-reduced-motion ripple guard.
    expect(spotlightHtml).toContain('pointer-events: none')
    expect(spotlightHtml).toContain('#spotlight-root[data-mode="dry_run"] .spotlight-frame')
    expect(spotlightHtml).toContain('border-style: dashed')
    expect(spotlightHtml).toContain('@media (prefers-reduced-motion: reduce)')
    expect(spotlightHtml).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.spotlight-ripple\.is-active[\s\S]*animation:\s*none/)

    applySpotlightViewState({
      visible: true,
      phase: 'spotlight',
      mode: 'dry_run',
      label: '预演：点击 (640, 360)',
      frame: { x: 12, y: 32, w: 48, h: 48 },
      point: { x: 36, y: 56 },
      ripple: true,
      rippleSeq: 1,
    })

    const root = document.getElementById('spotlight-root')!
    const badge = document.getElementById('spotlight-badge')!
    const labelEl = document.getElementById('spotlight-label')!
    const frameEl = document.getElementById('spotlight-frame')!
    const bullseyeEl = document.getElementById('spotlight-bullseye')!
    const rippleEl = document.getElementById('spotlight-ripple')!

    expect(root.dataset.visible).toBe('true')
    expect(root.dataset.phase).toBe('spotlight')
    expect(root.dataset.mode).toBe('dry_run')
    expect(root.dataset.hasPoint).toBe('true')
    expect(badge.hidden).toBe(false)
    expect(labelEl.textContent).toBe('预演：点击 (640, 360)')
    expect(frameEl.style.left).toBe('12px')
    expect(frameEl.style.top).toBe('32px')
    expect(frameEl.style.width).toBe('48px')
    expect(frameEl.style.height).toBe('48px')
    expect(bullseyeEl.hidden).toBe(false)
    expect(bullseyeEl.style.left).toBe('36px')
    expect(bullseyeEl.style.top).toBe('56px')
    expect(rippleEl.hidden).toBe(false)
    expect(rippleEl.classList.contains('is-active')).toBe(true)

    // Paused without point hides bullseye & ripple and clears inline frame coordinates when omitted.
    applySpotlightViewState({
      visible: false,
      phase: 'paused',
      label: '已暂停操作，鼠标交还给你',
    })
    expect(root.dataset.visible).toBe('false')
    expect(root.dataset.phase).toBe('paused')
    expect(root.dataset.mode).toBe('live')
    expect(root.dataset.hasPoint).toBe('false')
    expect(bullseyeEl.hidden).toBe(true)
    expect(rippleEl.hidden).toBe(true)
    expect(rippleEl.classList.contains('is-active')).toBe(false)
    expect(frameEl.style.width).toBe('')
  })

  it('renders click-through SVG directional arrows, circles, and numbered step pins without focus capture', () => {
    mountSpotlightHtml()
    applySpotlightViewState({
      visible: true,
      phase: 'spotlight',
      mode: 'dry_run',
      label: '步骤 1 · 点击导出',
      frame: { x: 12, y: 32, w: 180, h: 160 },
      point: { x: 160, y: 150 },
      annotation: {
        shape: 'arrow',
        accent: 'emerald',
        stepNumber: 1,
        note: '点击导出',
        fromPoint: { x: 30, y: 48 },
      },
    })

    const root = document.getElementById('spotlight-root')!
    const layer = document.getElementById('spotlight-annotation')!
    const arrowLine = document.getElementById('spotlight-ann-arrow-line')!
    const arrowHead = document.getElementById('spotlight-ann-arrow-head')!
    const pin = document.getElementById('spotlight-ann-pin')!

    expect(root.dataset.annotation).toBe('arrow')
    expect(root.dataset.accent).toBe('emerald')
    expect(layer.hasAttribute('hidden')).toBe(false)
    expect(arrowLine.getAttribute('x1')).toBe('30')
    expect(arrowLine.getAttribute('y1')).toBe('48')
    expect(arrowHead.getAttribute('points')).toContain('160,150')
    expect(pin.hidden).toBe(false)
    expect(pin.textContent).toBe('1')
    expect(pin.style.transform).toContain('translate3d(')
  })
})
