/**
 * Ghost Spotlight overlay renderer: updates the animated intent frame, action badge,
 * target preview, confirmed pointer and click ripple without capturing focus or input.
 */
import { SPOTLIGHT_DEFAULT_LABEL, type GhostSpotlightViewState } from '../ghost-spotlight-protocol.ts'

export type { GhostSpotlightViewState } from '../ghost-spotlight-protocol.ts'

declare global {
  interface Window {
    __dshSpotlightUpdate?: (state: GhostSpotlightViewState) => void
    dshSpotlight?: {
      subscribe(listener: (state: GhostSpotlightViewState) => void): () => void
    }
  }
}

let lastRippleSeq: number | undefined
let pendingRippleRaf = 0

interface SpotlightDomCache {
  readonly root: HTMLElement
  readonly badge: HTMLElement
  readonly labelEl: HTMLElement
  readonly frameEl: HTMLElement | null
  readonly bullseyeEl: HTMLElement | null
  readonly rippleEl: HTMLElement | null
  readonly layer: HTMLElement | null
  readonly circleEl: HTMLElement | null
  readonly arrowLine: HTMLElement | null
  readonly arrowHead: HTMLElement | null
  readonly pinEl: HTMLElement | null
}

let cachedDom: SpotlightDomCache | undefined

function resolveSpotlightDom(): SpotlightDomCache | undefined {
  const root = document.getElementById('spotlight-root')
  if (root === null) { cachedDom = undefined; return undefined }
  if (cachedDom?.root === root) return cachedDom
  const badge = document.getElementById('spotlight-badge')
  const labelEl = document.getElementById('spotlight-label')
  if (badge === null || labelEl === null) return undefined
  cachedDom = {
    root,
    badge,
    labelEl,
    frameEl: document.getElementById('spotlight-frame'),
    bullseyeEl: document.getElementById('spotlight-bullseye'),
    rippleEl: document.getElementById('spotlight-ripple'),
    layer: document.getElementById('spotlight-annotation'),
    circleEl: document.getElementById('spotlight-ann-circle'),
    arrowLine: document.getElementById('spotlight-ann-arrow-line'),
    arrowHead: document.getElementById('spotlight-ann-arrow-head'),
    pinEl: document.getElementById('spotlight-ann-pin'),
  }
  return cachedDom
}

function applyFrameGeometry(frameEl: HTMLElement | null, state: GhostSpotlightViewState): void {
  if (frameEl === null) return
  if (state.frame !== undefined) {
    frameEl.style.left = `${state.frame.x}px`
    frameEl.style.top = `${state.frame.y}px`
    frameEl.style.width = `${state.frame.w}px`
    frameEl.style.height = `${state.frame.h}px`
    frameEl.style.right = 'auto'
    frameEl.style.bottom = 'auto'
    return
  }
  frameEl.style.left = ''
  frameEl.style.top = ''
  frameEl.style.width = ''
  frameEl.style.height = ''
  frameEl.style.right = ''
  frameEl.style.bottom = ''
}

function applyBullseyeState(
  root: HTMLElement,
  bullseyeEl: HTMLElement | null,
  rippleEl: HTMLElement | null,
  state: GhostSpotlightViewState,
): void {
  const showPoint = state.visible && state.point !== undefined
  root.dataset.hasPoint = showPoint ? 'true' : 'false'
  root.dataset.pointerConfirmed = String(
    showPoint && state.pointerConfirmed === true && state.mode === 'live' && state.phase === 'spotlight',
  )
  if (bullseyeEl === null) return
  if (!state.visible || state.point === undefined) {
    bullseyeEl.hidden = true
    bullseyeEl.style.left = ''
    bullseyeEl.style.top = ''
    if (rippleEl !== null) {
      if (pendingRippleRaf) { cancelAnimationFrame(pendingRippleRaf); pendingRippleRaf = 0 }
      rippleEl.hidden = true
      rippleEl.classList.remove('is-active')
    }
    if (!state.visible) lastRippleSeq = undefined
    return
  }

  bullseyeEl.hidden = false
  bullseyeEl.style.left = `${state.point.x}px`
  bullseyeEl.style.top = `${state.point.y}px`

  if (rippleEl === null) return
  if (state.ripple !== true) {
    if (pendingRippleRaf) { cancelAnimationFrame(pendingRippleRaf); pendingRippleRaf = 0 }
    rippleEl.hidden = true
    rippleEl.classList.remove('is-active')
    return
  }

  rippleEl.hidden = false
  if (state.rippleSeq === undefined || state.rippleSeq !== lastRippleSeq) {
    lastRippleSeq = state.rippleSeq
    const wasActive = rippleEl.classList.contains('is-active')
    if (!wasActive) {
      rippleEl.classList.add('is-active')
    } else if (typeof rippleEl.getAnimations === 'function') {
      for (const anim of rippleEl.getAnimations()) {
        anim.currentTime = 0
        anim.play()
      }
    } else {
      rippleEl.classList.remove('is-active')
      if (pendingRippleRaf) cancelAnimationFrame(pendingRippleRaf)
      pendingRippleRaf = requestAnimationFrame(() => {
        pendingRippleRaf = 0
        rippleEl.classList.add('is-active')
      })
    }
  }
}

function applyAnnotationOverlay(dom: SpotlightDomCache, state: GhostSpotlightViewState): void {
  const { root, layer, circleEl, arrowLine, arrowHead, pinEl } = dom
  const ann = state.visible ? state.annotation : undefined
  root.dataset.annotation = ann ? ann.shape : 'none'
  root.dataset.accent = ann ? ann.accent : 'sky'
  if (layer === null) return
  if (ann === undefined || state.point === undefined) {
    layer.setAttribute('hidden', '')
    if (pinEl !== null) pinEl.hidden = true
    return
  }
  layer.removeAttribute('hidden')
  const { x: tx, y: ty } = state.point
  if (circleEl !== null) {
    const showCircle = ann.shape === 'circle' || ann.shape === 'step_pin'
    circleEl.style.display = showCircle ? '' : 'none'
    circleEl.setAttribute('cx', String(tx))
    circleEl.setAttribute('cy', String(ty))
    circleEl.setAttribute('r', ann.shape === 'step_pin' ? '26' : '30')
  }
  const showArrow = ann.shape === 'arrow'
  if (arrowLine !== null && arrowHead !== null) {
    arrowLine.style.display = showArrow ? '' : 'none'
    arrowHead.style.display = showArrow ? '' : 'none'
    if (showArrow) {
      const fx = ann.fromPoint ? ann.fromPoint.x : Math.max(8, tx - 44)
      const fy = ann.fromPoint ? ann.fromPoint.y : Math.max(36, ty - 34)
      const angle = Math.atan2(ty - fy, tx - fx)
      const headLen = 11
      const lx = tx - Math.cos(angle) * 6
      const ly = ty - Math.sin(angle) * 6
      const p1x = lx - Math.cos(angle - Math.PI / 6) * headLen
      const p1y = ly - Math.sin(angle - Math.PI / 6) * headLen
      const p2x = lx - Math.cos(angle + Math.PI / 6) * headLen
      const p2y = ly - Math.sin(angle + Math.PI / 6) * headLen
      arrowLine.setAttribute('x1', String(fx))
      arrowLine.setAttribute('y1', String(fy))
      arrowLine.setAttribute('x2', String(Math.round(lx)))
      arrowLine.setAttribute('y2', String(Math.round(ly)))
      arrowHead.setAttribute('points', `${Math.round(tx)},${Math.round(ty)} ${Math.round(p1x)},${Math.round(p1y)} ${Math.round(p2x)},${Math.round(p2y)}`)
    }
  }
  if (pinEl !== null) {
    if (ann.stepNumber !== undefined) {
      pinEl.hidden = false
      pinEl.textContent = String(ann.stepNumber)
      pinEl.style.transform = `translate3d(${tx + 22}px, ${Math.max(28, ty - 24)}px, 0) translate(-50%, -50%)`
    } else {
      pinEl.hidden = true
    }
  }
}

export function applySpotlightViewState(state: GhostSpotlightViewState): void {
  const dom = resolveSpotlightDom()
  if (dom === undefined) return
  const { root, badge, labelEl, frameEl, bullseyeEl, rippleEl } = dom

  root.dataset.phase = state.phase
  root.dataset.mode = state.mode === 'dry_run' ? 'dry_run' : 'live'
  root.dataset.visible = state.visible ? 'true' : 'false'

  const text = typeof state.label === 'string' ? state.label.trim() : ''
  if (text.length > 0) {
    if (labelEl.textContent !== text) labelEl.textContent = text
    badge.hidden = false
  } else {
    if (labelEl.textContent !== SPOTLIGHT_DEFAULT_LABEL) labelEl.textContent = SPOTLIGHT_DEFAULT_LABEL
    badge.hidden = !state.visible
  }

  applyFrameGeometry(frameEl, state)
  applyBullseyeState(root, bullseyeEl, rippleEl, state)
  applyAnnotationOverlay(dom, state)
}

window.__dshSpotlightUpdate = applySpotlightViewState
const unsubscribeSpotlight = window.dshSpotlight?.subscribe(applySpotlightViewState)
if (unsubscribeSpotlight !== undefined) {
  window.addEventListener('pagehide', () => {
    if (pendingRippleRaf) { cancelAnimationFrame(pendingRippleRaf); pendingRippleRaf = 0 }
    unsubscribeSpotlight()
  }, { once: true })
}
