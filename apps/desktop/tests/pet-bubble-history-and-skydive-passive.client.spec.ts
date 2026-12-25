// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { readFileSync } from 'node:fs'
import { URL as FileURL } from 'node:url'
import type { PetDesktopAppearance, PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetPlayer, PetPlayerAppearance, PetPlayerCommand, PetPlayerOptions,
} from '@deepseek-ai/dsh-client-ui-avenlo-pet/player'
import { createPetBubbleHistoryStore } from '../src/client/pet-bubble-history.ts'
import type { DesktopPetHudMessage } from '../src/client/pet-document-types.ts'
import { mountPetDocument } from '../src/client/pet-document.ts'

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const sampleAppearance = (generation = 1): PetDesktopAppearance => ({
  generation,
  requestId: 'prepare-1',
  appearanceId: 'dragon',
  appearanceVersion: 'v1',
  appearanceRevision: 1,
  assets: [
    { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('synthetic idle'), digest: '0'.repeat(64) },
    { name: 'wave', role: 'action', mime: 'video/webm', dataBase64: btoa('synthetic wave'), digest: '0'.repeat(64) },
  ],
  catalog: {
    actions: [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'wave', role: 'action', pool: 'click' },
    ],
    scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
  },
})

const cleanups: (() => void)[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function setupActivatedPet() {
  const container = document.createElement('main')
  document.body.append(container)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let listener: ((message: PetDesktopMessage | DesktopPetHudMessage) => void) | undefined
  const api = {
    ready: vi.fn(async () => ({ generation: 1, identity: { petId: 'alpha', ownerEpoch: 'epoch-one' } })),
    report: vi.fn<PetRendererApi['report']>(async () => {}),
    input: vi.fn<PetRendererApi['input']>(async () => {}),
    move: vi.fn<PetRendererApi['move']>(async () => {}),
    subscribe: vi.fn((callback: Parameters<PetRendererApi['subscribe']>[0]) => {
      listener = callback as (message: PetDesktopMessage | DesktopPetHudMessage) => void
      return () => { listener = undefined }
    }),
  } satisfies PetRendererApi

  const players: Array<{
    options: PetPlayerOptions
    resolve: () => void
    play: Mock<PetPlayer['play']>
    cancel: Mock<(commandId: string) => void>
    dispose: Mock<() => void>
    setAppearance: Mock<(input: PetPlayerAppearance) => Promise<void>>
  }> = []

  const mounted = mountPetDocument(container, api, {
    loadTimeoutMs: 100,
    createPlayer: (options) => {
      let resolve!: () => void
      const preparing = new Promise<void>((ok) => { resolve = ok })
      const player = {
        options,
        resolve: () => { resolve() },
        setAppearance: vi.fn<(input: PetPlayerAppearance) => Promise<void>>(() => preparing),
        play: vi.fn<PetPlayer['play']>((_cmd: PetPlayerCommand) => ({ accepted: true })),
        cancel: vi.fn<(commandId: string) => void>(),
        dispose: vi.fn<() => void>(),
      }
      players.push(player)
      return player
    },
  })
  cleanups.push(() => { mounted.dispose() })
  await flush()

  const dispatch = (message: PetDesktopMessage | DesktopPetHudMessage) => { listener?.(message) }
  dispatch({ type: 'appearance', appearance: sampleAppearance(1) })
  players[0]!.resolve()
  await flush()
  dispatch({ type: 'activate', generation: 1, requestId: 'prepare-1', appearanceRevision: 1 })
  await flush()

  return { container, api, dispatch }
}

describe('P1: Desktop pet bubble recent history ring buffer & recall inbox', () => {
  it('maintains a bounded 20-item ring buffer, deduplicates consecutive identical text, and skips loading placeholders', () => {
    let clock = 10_000
    const store = createPetBubbleHistoryStore(20, () => clock)

    // Empty and placeholder strings (zh and en) are ignored
    expect(store.record({ text: '   ', ttl: 4500 })).toBeUndefined()
    expect(store.record({ text: '正在想…', ttl: 4500 })).toBeUndefined()
    expect(store.record({ text: 'Thinking...', ttl: 4500 })).toBeUndefined()
    expect(store.record({ text: 'Thinking…', ttl: 4500 })).toBeUndefined()
    expect(store.record({ text: 'Connecting...', ttl: 4500 })).toBeUndefined()
    expect(store.record({ text: 'Connecting…', ttl: 4500 })).toBeUndefined()
    expect(store.count()).toBe(0)

    // Consecutive identical text deduplicates while refreshing timestamp
    store.record({ text: '记得喝水呀', ttl: 12_000, interactiveMeta: { noticeId: 'proactive-ambient-1' } })
    clock += 5_000
    store.record({ text: '记得喝水呀', ttl: 12_000, interactiveMeta: { noticeId: 'proactive-ambient-2' } })
    expect(store.count()).toBe(1)
    expect(store.list()[0]?.timestamp).toBe(15_000)
    expect(store.list()[0]?.source).toBe('proactive')

    // Ring buffer caps at 20 entries, retaining newest first
    for (let i = 1; i <= 25; i += 1) {
      clock += 1_000
      store.record({ text: `历史消息 #${String(i)}`, ttl: 10_000, source: 'reply' })
    }
    expect(store.count()).toBe(20)
    expect(store.list()[0]?.text).toBe('历史消息 #25')
    expect(store.list()[19]?.text).toBe('历史消息 #6')
  })

  it('retains missed proactive bubbles after auto-dismissal and lets users recall or clear them from the context menu inbox', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T15:00:00Z'))
    const { container, api, dispatch } = await setupActivatedPet()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const status = container.querySelector<HTMLElement>('.pet-bubble')!

    // 1. Emit two proactive messages and let them auto-dismiss well past 45s
    dispatch({
      type: 'notice',
      generation: 1,
      text: '我刚写好了一篇小日记，要一起看看吗？',
      noticeId: 'inner-diary-1',
      priority: 'interactive',
      actions: [{ id: 'quick-chat', label: '打字回', primary: true, draft: '给我看看小日记' }],
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(status.classList.contains('is-on')).toBe(false)

    dispatch({
      type: 'notice',
      generation: 1,
      text: '连续专注挺久啦，站起来活动一下肩膀吧。',
      noticeId: 'flow-break-1',
      priority: 'interactive',
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(status.classList.contains('is-on')).toBe(false)

    // 2. Open context menu -> shows "最近消息 (2)"
    body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 120 }))
    const historyMenuItem = container.querySelector<HTMLButtonElement>('[data-pet-history]')
    expect(historyMenuItem).not.toBeNull()
    expect(historyMenuItem?.textContent).toContain('最近消息 (2)')

    // 3. Click menu item -> mounts recall popover and exposes panelOpen: true to Electron hit regions
    historyMenuItem!.click()
    const panel = container.querySelector<HTMLElement>('[data-pet-history-panel]')
    expect(panel).not.toBeNull()
    expect(panel?.textContent).toContain('最近消息 (2)')
    expect(panel?.textContent).toContain('我刚写好了一篇小日记')
    expect(panel?.textContent).toContain('连续专注挺久啦')
    expect(api.input.mock.calls.at(-1)?.[1]?.panelOpen).toBe(true)

    // 4. Click older diary entry -> closes popover and re-presents bubble with original interactive action chip
    const items = panel!.querySelectorAll<HTMLButtonElement>('[data-pet-history-item]')
    expect(items).toHaveLength(2)
    items[1]!.click()
    expect(container.querySelector('[data-pet-history-panel]')).toBeNull()
    expect(status.classList.contains('is-on')).toBe(true)
    expect(status.textContent).toContain('我刚写好了一篇小日记')
    expect(status.querySelector('[data-pet-bubble-action="quick-chat"]')).not.toBeNull()

    // 5. Reopen history -> recall did NOT duplicate entries (still 2), and clicking 清空 empties inbox
    body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 120 }))
    container.querySelector<HTMLButtonElement>('[data-pet-history]')!.click()
    const reopened = container.querySelector<HTMLElement>('[data-pet-history-panel]')!
    expect(reopened.querySelectorAll('[data-pet-history-item]')).toHaveLength(2)
    reopened.querySelector<HTMLButtonElement>('[data-pet-history-clear]')!.click()
    expect(reopened.textContent).toContain('最近还没有桌宠消息')

    // Escape closes history panel cleanly
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(container.querySelector('[data-pet-history-panel]')).toBeNull()
  })

  it('observes history panel resize, re-layouts on live updates & clear, manages dialog focus, and keeps focus/contrast CSS clean (#81 P0 #2/#3, P1 #9)', async () => {
    const resizeCallbacks: Array<() => void> = []
    const observeSpy = vi.fn()
    const disconnectSpy = vi.fn()
    vi.stubGlobal('ResizeObserver', class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) { resizeCallbacks.push(() => { cb([], this) }) }
      observe = observeSpy
      unobserve = vi.fn()
      disconnect = disconnectSpy
    })
    try {
      const { container, api, dispatch } = await setupActivatedPet()
      const body = container.querySelector<HTMLElement>('[data-pet-body]')!

      dispatch({ type: 'notice', generation: 1, text: '第一条提醒', noticeId: 'proactive-1', priority: 'interactive' })
      body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 120 }))
      container.querySelector<HTMLButtonElement>('[data-pet-history]')!.click()

      const panel = container.querySelector<HTMLElement>('[data-pet-history-panel]')!
      expect(observeSpy).toHaveBeenCalledWith(panel)
      // Opening dialog moves keyboard focus to the first history item
      expect(document.activeElement).toBe(panel.querySelector('[data-pet-history-item]'))

      // ResizeObserver callback re-layouts and syncs Electron hit rects
      Object.defineProperties(panel, { offsetWidth: { value: 312, configurable: true }, offsetHeight: { value: 220, configurable: true } })
      api.input.mockClear()
      resizeCallbacks.at(-1)?.()
      expect(api.input).toHaveBeenCalled()

      // Live new bubble arriving while open refreshes DOM and re-runs layout + syncInput
      api.input.mockClear()
      dispatch({ type: 'notice', generation: 1, text: '第二条实时新消息', noticeId: 'inner-2', priority: 'interactive' })
      expect(panel.querySelectorAll('[data-pet-history-item]')).toHaveLength(2)
      expect(api.input).toHaveBeenCalled()

      // Clicking 清空 empties list, re-syncs input, and moves focus to close button (never drops to body)
      api.input.mockClear()
      panel.querySelector<HTMLButtonElement>('[data-pet-history-clear]')!.click()
      expect(api.input).toHaveBeenCalled()
      expect(document.activeElement).toBe(panel.querySelector('[data-pet-history-close]'))

      // Closing disconnects ResizeObserver cleanly
      panel.querySelector<HTMLButtonElement>('[data-pet-history-close]')!.click()
      expect(disconnectSpy).toHaveBeenCalled()
      expect(container.querySelector('[data-pet-history-panel]')).toBeNull()

      // CSS guardrails: unclipped focus ring, scrollbar gutter, WCAG AA whisper badge (#065f46), 28px controls, reduced-motion
      const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
      expect(css).toMatch(/\.pet-history-body\s*\{[^}]*scrollbar-gutter:\s*stable/u)
      expect(css).toContain('#pet-root .pet-history-item:focus-visible { outline: 2px solid var(--pet-accent); outline-offset: -2px; }')
      expect(css).toMatch(/\.pet-history-source\.is-source-whisper\s*\{[^}]*color:\s*#065f46;/u)
      expect(css).toMatch(/\.pet-history-action\s*\{[^}]*min-height:\s*28px;/u)
      expect(css).toMatch(/\.pet-history-close\s*\{[^}]*width:\s*28px;\s*height:\s*28px;/u)
      expect(css).toContain('.pet-history-item:active { transform: none; }')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('P2: Skydive passive mode status indicator chip', () => {
  it('displays a non-intrusive click-through indicator when entering Skydive passive mode and clears cleanly on exit', async () => {
    const { container, api, dispatch } = await setupActivatedPet()
    const body = container.querySelector<HTMLElement>('[data-pet-body]')!
    const chip = container.querySelector<HTMLElement>('[data-pet-skydive-passive]')!
    const statusPill = container.querySelector<HTMLElement>('[data-pet-status-pill]')!

    expect(chip).not.toBeNull()
    expect(chip.hidden).toBe(true)
    expect(container.dataset.petSkydivePassive).toBeUndefined()

    // Seed companion state & hover so statusPill is active before entering Skydive passive
    dispatch({
      type: 'command',
      command: { kind: 'companion-state', generation: 1, activity: '看文档', moodLabel: '专注中' },
    })
    body.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    expect(statusPill.hidden).toBe(false)

    // Open menu before entering passive mode to confirm transient overlays close
    body.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientY: 100 }))
    expect(container.querySelector<HTMLDetailsElement>('.pet-menu')?.open).toBe(true)

    // Enter Skydive passive mode
    api.input.mockClear()
    vi.spyOn(chip, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 6, 140, 22))
    dispatch({ type: 'skydive-passive', generation: 1, passive: true })

    expect(chip.hidden).toBe(false)
    expect(chip.textContent).toContain('语音接管中 · 桌宠休眠')
    expect(container.dataset.petSkydivePassive).toBe('true')
    expect(statusPill.hidden).toBe(true)
    expect(container.querySelector<HTMLDetailsElement>('.pet-menu')?.open).toBe(false)

    // Chip must NEVER be included in interactive hit rects (preserves 100% click-through)
    const sentRects = api.input.mock.calls.at(-1)?.[1]?.rects ?? []
    expect(sentRects.some(r => r.x === 80 && r.y === 6 && r.width === 140 && r.height === 22)).toBe(false)

    // Stale generation message is ignored
    dispatch({ type: 'skydive-passive', generation: 99, passive: false })
    expect(chip.hidden).toBe(false)

    // Exit Skydive passive mode clears indicator cleanly
    dispatch({ type: 'skydive-passive', generation: 1, passive: false })
    expect(chip.hidden).toBe(true)
    expect(container.dataset.petSkydivePassive).toBeUndefined()
  })

  it('clamps Skydive chip to viewport edges, resolves bubble collisions, and avoids horizontal entrance jump in CSS (#81 P1 #8)', async () => {
    const { container, dispatch } = await setupActivatedPet()
    const chip = container.querySelector<HTMLElement>('[data-pet-skydive-passive]')!
    const bubble = container.querySelector<HTMLElement>('.pet-bubble')!

    Object.defineProperties(chip, { offsetWidth: { value: 160, configurable: true }, offsetHeight: { value: 24, configurable: true } })
    Object.defineProperties(bubble, { offsetWidth: { value: 200, configurable: true }, offsetHeight: { value: 48, configurable: true } })

    // Place pet near left monitor edge (x = 4) and activate Skydive passive chip
    dispatch({
      type: 'layout',
      generation: 1,
      layout: { bounds: { x: 4, y: 120, width: 200, height: 200 }, viewport: { x: 0, y: 0, width: 1200, height: 900 } },
    })
    dispatch({ type: 'skydive-passive', generation: 1, passive: true })

    expect(chip.hidden).toBe(false)
    // Chip center must be clamped inside [minX + chipW/2 = 84, maxX - chipW/2] -> left in anchor coords >= 80px
    const clampedCenterViewport = (parseFloat(chip.style.left) || 0) + 4
    expect(clampedCenterViewport).toBeGreaterThanOrEqual(84)

    // When an active bubble overlaps the chip's top slot, chip shifts cleanly out of the bubble rect
    dispatch({ type: 'notice', generation: 1, text: '测试碰撞气泡', priority: 'normal' })
    const bubbleTop = (parseFloat(bubble.style.top) || 0) + 120
    const bubbleBottom = bubbleTop + 48
    const chipTop = (parseFloat(chip.style.top) || 0) + 120
    const chipBottom = chipTop + 24
    const verticallyOverlapping = chipTop < bubbleBottom && chipBottom > bubbleTop
    expect(chip.hidden || !verticallyOverlapping).toBe(true)

    // CSS uses translate: -50% 0 + petSkydiveChipIn (no transform conflict with petWorkPillIn)
    const css = readFileSync(new FileURL('../src/client/pet.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.pet-skydive-chip\s*\{[^}]*translate:\s*-50%\s+0;/u)
    expect(css).toMatch(/\.pet-skydive-chip\s*\{[^}]*animation:\s*petSkydiveChipIn/u)
    expect(css).toContain('@keyframes petSkydiveChipIn')
  })
})
