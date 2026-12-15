/**
 * Ghost Spotlight overlay renderer: updates the animated intent frame and action badge
 * without capturing focus or pointer input.
 */
export interface GhostSpotlightViewState {
  readonly visible: boolean
  readonly phase: 'spotlight' | 'paused'
  readonly label?: string
}

declare global {
  interface Window {
    __dshSpotlightUpdate?: (state: GhostSpotlightViewState) => void
  }
}

const root = document.getElementById('spotlight-root')
const badge = document.getElementById('spotlight-badge')
const labelEl = document.getElementById('spotlight-label')

export function applySpotlightViewState(state: GhostSpotlightViewState): void {
  if (!root || !badge || !labelEl) return
  root.dataset.phase = state.phase
  root.dataset.visible = state.visible ? 'true' : 'false'
  const text = typeof state.label === 'string' ? state.label.trim() : ''
  if (text.length > 0) {
    labelEl.textContent = text
    badge.hidden = false
  } else {
    labelEl.textContent = 'Avenlo 协同操作中'
    badge.hidden = !state.visible
  }
}

window.__dshSpotlightUpdate = applySpotlightViewState
