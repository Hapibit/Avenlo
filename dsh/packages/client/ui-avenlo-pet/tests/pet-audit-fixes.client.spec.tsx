// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, zh } from '../src/client/locales.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { PET_PANEL_ID, PetPage } from '../src/client/PetPage.tsx'
import { createBrowserPetCarrier, type BrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import {
  DOCK_ESTIMATED_HEIGHT,
  isSplitPaneAvoidanceActive,
  resolveDockPlacement,
  VIEWPORT_EDGE_PAD,
} from '../src/client/web-pet-carrier-geometry.ts'
import { petFixture } from './fixture.client.ts'
import { createTestPetPageProps } from './test-pet-page-props.client.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function mkRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height }),
  }
}

let activeCarrier: BrowserPetCarrier | undefined

afterEach(() => {
  activeCarrier?.dispose()
  activeCarrier = undefined
  cleanup()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  document.head.innerHTML = ''
})

describe('Audit-3 P0: Web pet dock flips above near viewport bottom and stays clamped in 1440x900 and 1280x720', () => {
  it.each([
    { label: '1440x900 Hero bottom-right (bottom=44px)', vw: 1440, vh: 900, stageLeft: 1204, stageTop: 644, stageW: 212, stageH: 212 },
    { label: '1440x900 Hero bottom-right (bottom=16px)', vw: 1440, vh: 900, stageLeft: 1204, stageTop: 672, stageW: 212, stageH: 212 },
    { label: '1280x720 Hero bottom-right (bottom=44px)', vw: 1280, vh: 720, stageLeft: 1044, stageTop: 464, stageW: 212, stageH: 212 },
    { label: '1280x720 dragged near bottom-left edge', vw: 1280, vh: 720, stageLeft: 12, stageTop: 500, stageW: 180, stageH: 180 },
  ])('flips dock upward and clamps inside viewport bounds for $label', ({ vw, vh, stageLeft, stageTop, stageW, stageH }) => {
    const resolved = resolveDockPlacement({
      stageLeft,
      stageTop,
      stageWidth: stageW,
      stageHeight: stageH,
      dockWidth: 252,
      dockHeight: DOCK_ESTIMATED_HEIGHT,
      viewportWidth: vw,
      viewportHeight: vh,
      anchorX: stageLeft < vw / 2 ? 'left' : 'right',
    })

    expect(resolved.placement).toBe('above')
    expect(resolved.projectedBottom).toBeLessThanOrEqual(vh - VIEWPORT_EDGE_PAD)
    expect(resolved.projectedTop).toBeGreaterThanOrEqual(VIEWPORT_EDGE_PAD)
    expect(resolved.projectedLeft).toBeGreaterThanOrEqual(VIEWPORT_EDGE_PAD)
    expect(resolved.projectedRight).toBeLessThanOrEqual(vw - VIEWPORT_EDGE_PAD)
  })

  it('keeps dock below when pet sits near the top of the viewport', () => {
    const resolved = resolveDockPlacement({
      stageLeft: 1160,
      stageTop: 28,
      stageWidth: 180,
      stageHeight: 180,
      dockWidth: 252,
      dockHeight: 72,
      viewportWidth: 1440,
      viewportHeight: 900,
      anchorX: 'right',
    })
    expect(resolved.placement).toBe('below')
    expect(resolved.projectedBottom).toBeLessThanOrEqual(900 - VIEWPORT_EDGE_PAD)
    expect(resolved.projectedRight).toBeLessThanOrEqual(1440 - VIEWPORT_EDGE_PAD)
  })

  it('applies data-dock-placement="above" in live Web carrier on Hero 1440x900 and 1280x720', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevW = window.innerWidth
    const prevH = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })

    const hero = document.createElement('div')
    hero.setAttribute('data-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = 'Avenlo'
    headline.getBoundingClientRect = () => mkRect(420, 260, 600, 64)
    hero.appendChild(headline)
    document.body.appendChild(hero)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      const claimed = await carrier!.claimOwner!({ expectedOwner: null })
      await carrier!.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken: claimed.ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      expect(root.dataset.heroSafe).toBe('true')
      expect(root.dataset.dockPlacement).toBe('above')

      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 720 })
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.dockPlacement).toBe('above')

      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toContain('.avenlo-web-pet-root[data-dock-placement="above"] .avenlo-web-pet-dock')
      expect(styleSheet).toContain('bottom: calc(100% + 6px)')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevW })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevH })
    }
  })
})

describe('Audit-3 P0: split-pane Graph workbench suppresses passive bubbles and recovers on single-pane', () => {
  it('detects split-pane avoidance when right workbench narrows conversation area', () => {
    expect(isSplitPaneAvoidanceActive({
      rightbarWidth: 560,
      leftSidebarWidth: 240,
      viewportWidth: 1440,
      hasOpenGraphWorkbench: true,
    })).toBe(true)

    expect(isSplitPaneAvoidanceActive({
      rightbarWidth: 0,
      leftSidebarWidth: 240,
      viewportWidth: 1440,
      hasOpenGraphWorkbench: false,
    })).toBe(false)
  })

  it('auto-suppresses non-interactive bubbles in Graph split-pane, preserves interactive bubbles, and restores on close', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevW = window.innerWidth
    const prevH = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })

    const frame = document.createElement('div')
    const leftSidebar = document.createElement('aside')
    leftSidebar.setAttribute('data-sidebar-col', '')
    leftSidebar.getBoundingClientRect = () => mkRect(0, 0, 240, 900)

    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => mkRect(264, 760, 592, 112)

    const rightbarCol = document.createElement('div')
    rightbarCol.setAttribute('data-rightbar-col', '')
    let rightbarOpen = true
    rightbarCol.getBoundingClientRect = () => (rightbarOpen ? mkRect(880, 0, 560, 900) : mkRect(1440, 0, 0, 900))
    const panel = document.createElement('div')
    panel.setAttribute('data-sidebar-right-panel', 'push')
    panel.setAttribute('data-sidebar-right-open', 'true')
    panel.getBoundingClientRect = () => (rightbarOpen ? mkRect(880, 0, 560, 900) : mkRect(1440, 0, 0, 900))
    const graphWorkbench = document.createElement('div')
    graphWorkbench.setAttribute('data-avenlo-execution-graph', '')
    graphWorkbench.getBoundingClientRect = () => (rightbarOpen ? mkRect(880, 0, 560, 900) : mkRect(1440, 0, 0, 900))
    panel.appendChild(graphWorkbench)
    rightbarCol.appendChild(panel)
    frame.append(leftSidebar, composer, rightbarCol)
    document.body.appendChild(frame)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      const claimed = await carrier!.claimOwner!({ expectedOwner: null })
      await carrier!.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken: claimed.ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!

      expect(root.dataset.splitPane).toBe('true')
      expect(root.dataset.splitCompact).toBe('true')
      expect(Number.parseInt(root.style.right, 10)).toBeGreaterThanOrEqual(560 + VIEWPORT_EDGE_PAD)
      // Tucked cleanly above composer without overlapping composer top
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(900 - 760 + 12)

      // Passive notice bubble is automatically suppressed in split-pane mode
      await carrier!.notice({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken: claimed.ownerToken,
        text: '这是一条不应遮挡 AI 正文的普通气泡',
      })
      expect(bubble.dataset.visible).toBe('true')
      expect(bubble.dataset.splitSuppressed).toBe('true')

      // Interactive action bubble remains visible when explicitly triggered
      await carrier!.notice({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken: claimed.ownerToken,
        priority: 'interactive',
        text: '需要继续执行吗？',
        actions: [{ id: 'continue', label: '继续', primary: true }],
      })
      expect(bubble.dataset.splitSuppressed).toBeUndefined()

      // Show a passive bubble again, then close the right split-pane -> naturally restores!
      await carrier!.notice({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken: claimed.ownerToken,
        text: '切回宽屏后恢复展示',
      })
      expect(bubble.dataset.splitSuppressed).toBe('true')

      rightbarOpen = false
      panel.setAttribute('data-sidebar-right-open', 'false')
      graphWorkbench.setAttribute('hidden', '')
      window.dispatchEvent(new Event('resize'))

      expect(root.dataset.splitPane).toBeUndefined()
      expect(root.dataset.splitCompact).toBeUndefined()
      expect(bubble.dataset.splitSuppressed).toBeUndefined()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevW })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevH })
    }
  })
})

describe('Audit-5 P1: Pet nav icon matches 16x16 linear outline system', () => {
  it('registers a 16x16 fill=none stroke=currentColor strokeWidth=1.5 linear SVG icon for settings.section.icon', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
    ctx.provide('remote:avenloPet', {
      watch: async function* (signal: AbortSignal) {
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      },
      configure: vi.fn(),
      importAppearance: vi.fn(),
      play: vi.fn(),
      stop: vi.fn(),
      catalog: vi.fn(),
      asset: vi.fn(),
      confirmAppearance: vi.fn(),
      rendererReady: vi.fn(),
      rendererDetached: vi.fn(),
      report: vi.fn(),
      sendInput: vi.fn(),
    } as never)
    ctx.provide('sessions', {
      create: vi.fn(),
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
    } as never)
    ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
    ctx.provide('uiWorkspace', { openSession: vi.fn() } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class Resources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new Resources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
      },
    } as never, () => null)

    const fiber = ctx.plugin({ inject: [...inject], apply: innerCtx => mountPetUi(innerCtx, [], undefined) })
    try {
      await fiber
      const iconEntry = ctx.slots.entries('settings.section.icon').find(entry => entry.options.id === PET_PANEL_ID)
      expect(iconEntry).toBeDefined()
      const IconComp = iconEntry!.component as React.ComponentType<{ size?: number }>
      const { container } = render(createElement(IconComp, { size: 16 }))
      const svg = container.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
      expect(svg?.getAttribute('width')).toBe('16')
      expect(svg?.getAttribute('height')).toBe('16')
      expect(svg?.getAttribute('fill')).toBe('none')
      expect(svg?.getAttribute('stroke')).toBe('currentColor')
      expect(svg?.getAttribute('stroke-width')).toBe('1.5')
      expect(svg?.querySelectorAll('circle')).toHaveLength(0)
      expect(svg?.querySelectorAll('path').length).toBeGreaterThanOrEqual(1)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('Audit-5 P1: Pet settings page flattens nested borders and collapses size/margin parameters', () => {
  it('removes intermediate box border/fill on .settingItem > .subPanel and folds 462px + 3 margins into compact disclosure', () => {
    const cssSource = readFileSync(
      resolve(import.meta.dirname, '../src/client/PetPage.module.css'),
      'utf8',
    )
    const subPanelRule = cssSource.match(/\.settingItem\s*>\s*\.subPanel\s*\{([\s\S]*?)\}/u)?.[1] ?? ''
    expect(subPanelRule).toContain('border: 0')
    expect(subPanelRule).toContain('background: transparent')

    const view = petFixture()
    view.profile.sizePx = 462
    const props = createTestPetPageProps(view, { t: translate })
    const rendered = render(<PetPage {...props} />)

    const details = rendered.container.querySelector<HTMLDetailsElement>('[data-pet-size-margins-details]')
    expect(details).not.toBeNull()
    expect(details?.open).toBe(false)
    expect(details?.querySelector('summary')?.textContent).toContain('462')
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.petSize }).closest('details')).toBe(details)
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.screenLimit }).closest('details')).toBe(details)
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.offsetX }).closest('details')).toBe(details)
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.offsetY }).closest('details')).toBe(details)

    // Auto-opens when sizePx is invalid so validation errors stay visible
    rendered.unmount()
    const invalidView = petFixture()
    invalidView.profile.sizePx = 3000
    const invalidRender = render(<PetPage {...createTestPetPageProps(invalidView, { t: translate })} />)
    const invalidDetails = invalidRender.container.querySelector<HTMLDetailsElement>('[data-pet-size-margins-details]')
    expect(invalidDetails?.open).toBe(true)
    expect(screen.getByText(zh.invalidPetSize)).toBeTruthy()
  })
})
