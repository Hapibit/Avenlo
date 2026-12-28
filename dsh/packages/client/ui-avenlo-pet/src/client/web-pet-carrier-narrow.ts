/** Narrow-viewport (<768px) badge collapse/expand controls and supplemental carrier CSS. */
import type { PetCopy } from './web-pet-carrier-bubble.ts'
import { isNarrowViewport } from './web-pet-carrier-layout.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** Stacking order constants keeping the floating Web pet strictly below drawer masks (70) and drawers (71). */
export const WEB_PET_Z_INDEX = {
  fxLayer: 55,
  root: 60,
  scoreBurst: 64,
  score: 65,
  actionPicker: 68,
  menu: 69,
} as const

/** Supplemental carrier styles for narrow-viewport collapse badge, composer bubble blocking, and wide panels. */
export const WEB_PET_NARROW_CSS = `
    .avenlo-web-pet-bubble[data-composer-blocked="true"],
    .avenlo-web-pet-bubble[data-split-suppressed="true"] {
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
    .avenlo-web-pet-root[data-wide-panel-collapsed="true"],
    body:has([data-avenlo-token-usage-page], [data-global-panel]) .avenlo-web-pet-root {
      opacity: 0;
      visibility: hidden;
      pointer-events: none !important;
    }
    .avenlo-web-pet-root[data-wide-panel-collapsed="true"] *,
    body:has([data-avenlo-token-usage-page], [data-global-panel]) .avenlo-web-pet-root * {
      pointer-events: none !important;
    }
    .avenlo-web-pet-expand-badge {
      display: none;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: 40px;
      height: 40px;
      padding: 0;
      border: 0.5px solid var(--dsw-alias-border-l2);
      border-radius: 999px;
      corner-shape: round;
      background: var(--dsw-alias-bg-layer-1);
      color: var(--dsw-alias-brand-primary);
      box-shadow: var(--dsw-shadow-lv2);
      pointer-events: auto;
      cursor: pointer;
      transition: background-color 140ms ease-out, border-color 140ms ease-out, transform 100ms ease-out;
    }
    .avenlo-web-pet-expand-badge:active {
      transform: scale(0.95);
    }
    .avenlo-web-pet-collapse-btn {
      display: none;
      position: absolute;
      top: -6px;
      right: -6px;
      z-index: 5;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0.5px solid var(--dsw-alias-border-l2);
      border-radius: 999px;
      corner-shape: round;
      background: var(--dsw-alias-bg-layer-1);
      color: var(--dsw-alias-label-secondary);
      box-shadow: var(--dsw-shadow-lv1, var(--dsw-shadow-lv2));
      pointer-events: auto;
      cursor: pointer;
    }
    .avenlo-web-pet-expand-badge:focus-visible,
    .avenlo-web-pet-collapse-btn:focus-visible {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 2px;
    }
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-expand-badge {
      display: inline-flex;
    }
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-stage,
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-dock,
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-call,
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-chat,
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-bubble,
    .avenlo-web-pet-root[data-narrow-collapsed="true"] .avenlo-web-pet-collapse-btn {
      display: none !important;
    }
    @media (max-width: 767px) {
      .avenlo-web-pet-root[data-narrow-collapsed="false"] .avenlo-web-pet-collapse-btn {
        display: inline-flex;
      }
      .avenlo-web-pet-root[data-anchor-x="left"][data-narrow-collapsed="false"] .avenlo-web-pet-collapse-btn {
        right: auto;
        left: -6px;
      }
    }
    .avenlo-web-pet-root[data-hero-safe="true"] {
      align-items: flex-end;
      padding-bottom: 0;
    }
    .avenlo-web-pet-root[data-hero-safe="true"][data-anchor-x="left"] {
      align-items: flex-start;
    }
    .avenlo-web-pet-root[data-hero-safe="true"] .avenlo-web-pet-dock {
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      margin-top: 0;
    }
    .avenlo-web-pet-root[data-hero-safe="true"][data-anchor-x="left"] .avenlo-web-pet-dock {
      right: auto;
      left: 0;
    }
    .avenlo-web-pet-root[data-split-compact="true"] {
      margin-bottom: 0;
    }
    .avenlo-web-pet-root[data-dock-placement="above"] .avenlo-web-pet-dock {
      position: absolute;
      top: auto;
      bottom: calc(100% + 6px);
      left: 50%;
      right: auto;
      margin-top: 0;
      transform: translate(calc(-50% + var(--avenlo-dock-shift-x, 0px)), -4px);
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-open="true"] .avenlo-web-pet-dock,
    .avenlo-web-pet-root[data-dock-placement="above"]:focus-within .avenlo-web-pet-dock {
      transform: translate(calc(-50% + var(--avenlo-dock-shift-x, 0px)), 0);
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="right"] .avenlo-web-pet-dock {
      left: auto;
      right: 0;
      transform: translate(var(--avenlo-dock-shift-x, 0px), -4px);
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="right"][data-dock-open="true"] .avenlo-web-pet-dock,
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="right"]:focus-within .avenlo-web-pet-dock {
      transform: translate(var(--avenlo-dock-shift-x, 0px), 0);
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="left"] .avenlo-web-pet-dock {
      left: 0;
      right: auto;
      transform: translate(var(--avenlo-dock-shift-x, 0px), -4px);
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="left"][data-dock-open="true"] .avenlo-web-pet-dock,
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="left"]:focus-within .avenlo-web-pet-dock {
      transform: translate(var(--avenlo-dock-shift-x, 0px), 0);
    }
    @media (hover: hover) and (pointer: fine) {
      .avenlo-web-pet-root[data-dock-placement="above"]:hover .avenlo-web-pet-dock {
        transform: translate(calc(-50% + var(--avenlo-dock-shift-x, 0px)), 0);
      }
      .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="right"]:hover .avenlo-web-pet-dock,
      .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="left"]:hover .avenlo-web-pet-dock {
        transform: translate(var(--avenlo-dock-shift-x, 0px), 0);
      }
    }
    .avenlo-web-pet-root[data-dock-placement="above"][data-dock-open="true"] .avenlo-web-pet-bubble:not([data-placement]) {
      bottom: calc(100% + var(--avenlo-dock-height, 76px) + 14px);
    }
    @media (max-width: 640px) {
      .avenlo-web-pet-dock {
        position: absolute;
        top: calc(100% + 2px);
        margin-top: 0;
      }
      .avenlo-web-pet-root[data-anchor-x="right"] .avenlo-web-pet-dock {
        left: auto;
        right: 0;
      }
      .avenlo-web-pet-root[data-anchor-x="left"] .avenlo-web-pet-dock {
        left: 0;
        right: auto;
      }
      .avenlo-web-pet-root[data-dock-placement="above"] .avenlo-web-pet-dock {
        top: auto;
        bottom: calc(100% + 6px);
      }
    }
    .avenlo-web-pet-hold[data-holding="true"] ~ .avenlo-web-pet-video {
      opacity: 0;
    }
    @media (prefers-reduced-motion: reduce) {
      .avenlo-web-pet-expand-badge {
        transition: background-color 120ms ease-out;
      }
      .avenlo-web-pet-expand-badge:active {
        transform: none;
      }
      .avenlo-web-pet-root[data-dock-placement="above"] .avenlo-web-pet-dock {
        transform: translate(calc(-50% + var(--avenlo-dock-shift-x, 0px)), 0);
      }
      .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="right"] .avenlo-web-pet-dock,
      .avenlo-web-pet-root[data-dock-placement="above"][data-dock-align="left"] .avenlo-web-pet-dock {
        transform: translate(var(--avenlo-dock-shift-x, 0px), 0);
      }
    }
`

type NarrowCollapseMode = 'auto' | 'expanded' | 'collapsed'

/** Handle returned by `attachNarrowCollapseControls` to synchronize viewport state and tear down listeners. */
export interface NarrowCollapseHandle {
  sync(): void
  dispose(): void
}

function createSvgIcon(pathD: string, size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.6')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

/**
 * Attach narrow-viewport (`<768px`) expand badge and collapse button to a Web pet root element.
 * @param root The slot's root container element.
 * @param copy Localized copy dictionary.
 * @param onStateChange Callback invoked after user clicks expand or collapse so layout/bubble re-sync.
 * @returns Sync and dispose controls.
 */
export function attachNarrowCollapseControls(
  root: HTMLDivElement,
  copy: PetCopy,
  onStateChange: () => void,
): NarrowCollapseHandle {
  let mode: NarrowCollapseMode = 'auto'

  const expandBadge = document.createElement('button')
  expandBadge.type = 'button'
  expandBadge.className = 'avenlo-web-pet-expand-badge'
  expandBadge.dataset.petExpandBadge = ''
  expandBadge.setAttribute('aria-label', copy.webExpandPet)
  expandBadge.setAttribute('aria-expanded', 'true')
  expandBadge.appendChild(createSvgIcon('M8 2.5C5.2 2.5 3 4.6 3 7.3c0 2 1.2 3.7 3 4.4l.4 1.8 2-1.2c2.5-.2 4.6-2.3 4.6-5 0-2.7-2.2-4.8-5-4.8Z', 18))

  const collapseBtn = document.createElement('button')
  collapseBtn.type = 'button'
  collapseBtn.className = 'avenlo-web-pet-collapse-btn'
  collapseBtn.dataset.petCollapseBadge = ''
  collapseBtn.setAttribute('aria-label', copy.webCollapsePet)
  collapseBtn.appendChild(createSvgIcon('M4 8h8', 12))

  const sync = (): void => {
    if (isNarrowViewport()) {
      const collapsed = mode !== 'expanded'
      root.dataset.narrowCollapsed = collapsed ? 'true' : 'false'
      expandBadge.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      return
    }
    mode = 'auto'
    delete root.dataset.narrowCollapsed
    expandBadge.setAttribute('aria-expanded', 'true')
  }

  const stopDown = (event: Event): void => { event.stopPropagation() }
  const onExpand = (event: Event): void => {
    event.stopPropagation()
    mode = 'expanded'
    sync()
    onStateChange()
  }
  const onCollapse = (event: Event): void => {
    event.stopPropagation()
    mode = 'collapsed'
    sync()
    onStateChange()
  }

  expandBadge.addEventListener('pointerdown', stopDown)
  expandBadge.addEventListener('click', onExpand)
  collapseBtn.addEventListener('pointerdown', stopDown)
  collapseBtn.addEventListener('click', onCollapse)

  root.append(expandBadge, collapseBtn)
  sync()

  return {
    sync,
    dispose() {
      expandBadge.removeEventListener('pointerdown', stopDown)
      expandBadge.removeEventListener('click', onExpand)
      collapseBtn.removeEventListener('pointerdown', stopDown)
      collapseBtn.removeEventListener('click', onCollapse)
      expandBadge.remove()
      collapseBtn.remove()
    },
  }
}

/** Detect preferred color scheme from document inline style or system media query. */
export function detectDocumentColorScheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const scheme = document.documentElement.style.colorScheme
    if (scheme === 'dark' || scheme === 'light') return scheme
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}
