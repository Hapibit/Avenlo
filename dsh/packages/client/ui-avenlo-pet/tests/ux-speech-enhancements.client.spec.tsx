// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { isAutoplayBlockedError, splitSpeechSegments } from '../src/client/desktop-bridge-speech.ts'
import { clampWebSize, resolveBubblePlacement } from '../src/client/web-pet-carrier-layout.ts'
import { createBrowserPetCarrier, type BrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import { NS, zh } from '../src/client/locales.ts'
import { PetPage } from '../src/client/PetPage.tsx'
import { petFixture } from './fixture.client.ts'
import { createTestPetPageProps } from './test-pet-page-props.client.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

describe('UX enhancements: speech chunking, autoplay detection, web carrier ergonomics & web settings badges', () => {
  let activeCarrier: BrowserPetCarrier | undefined

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (!this.getAttribute('src')) return
      Object.defineProperties(this, { videoWidth: { value: 320 }, videoHeight: { value: 180 } })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })
  })

  afterEach(() => {
    activeCarrier?.dispose()
    activeCarrier = undefined
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.body.innerHTML = ''
    document.getElementById('avenlo-web-pet-styles')?.remove()
  })

  it('splits long replies along natural sentence boundaries under the 500-char server guard', () => {
    const short = '早安呀，大肥鱼上线啦！'
    expect(splitSpeechSegments(short)).toEqual([short])

    const sentence = '这是一句用于测试长文本自动分句的完整中文句子，确保每次朗读不会触发服务端五百字上限拦截。'
    const longText = Array.from({ length: 14 }, (_, i) => `${String(i + 1)}、${sentence}`).join('')
    const segments = splitSpeechSegments(longText, 300)
    expect(segments.length).toBeGreaterThanOrEqual(2)
    expect(segments.length).toBeLessThanOrEqual(6)
    for (const seg of segments) {
      expect(Array.from(seg).length).toBeLessThanOrEqual(300)
      expect(seg.length).toBeGreaterThan(0)
    }
  })

  it('identifies browser autoplay block errors without misclassifying timeout hangs', () => {
    expect(isAutoplayBlockedError(new Error('Audio context did not start'))).toBe(true)
    const domErr = new Error('play() failed because the user didn\'t interact with the document first')
    domErr.name = 'NotAllowedError'
    expect(isAutoplayBlockedError(domErr)).toBe(true)
    expect(isAutoplayBlockedError(new Error('Audio context resume timed out'))).toBe(false)
    expect(isAutoplayBlockedError(new Error('invalid reminder audio'))).toBe(false)
  })

  it('scales clampWebSize noticeably across configured widths on desktop viewports', () => {
    const prevWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    try {
      const compact = clampWebSize(240)
      const standard = clampWebSize(462)
      const large = clampWebSize(640)
      expect(compact).toBe(110)
      expect(standard).toBe(213)
      expect(large).toBe(294)
      expect(large).toBeGreaterThan(standard)
      expect(standard).toBeGreaterThan(compact)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevWidth })
    }
  })

  it('supports right-click context menu, drag position persistence/reset, speech phase controls, bubble close & auto-flip, rightbar relocation, sulking cooldown, and file drop', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ux-test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    // Simulate open right sidebar + centered composer squeezing bottom-right pet
    const rightbar = document.createElement('div')
    rightbar.setAttribute('data-rightbar-col', '')
    vi.spyOn(rightbar, 'getBoundingClientRect').mockReturnValue({
      x: 780, y: 0, left: 780, top: 0, right: 1280, bottom: 800, width: 500, height: 800, toJSON: () => ({}),
    })
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue({
      x: 340, y: 660, left: 340, top: 660, right: 760, bottom: 780, width: 420, height: 120, toJSON: () => ({}),
    })
    document.body.append(rightbar, composer)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      expect(carrier).toBeDefined()
      if (!carrier?.claimOwner) throw new Error('missing carrier')

      const events: PetDesktopEvent[] = []
      carrier.subscribe((event) => { events.push(event) })
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      const menu = root.querySelector<HTMLElement>('[data-pet-context-menu]')!

      // 1. Rightbar squeeze relocates smoothly to bottom-left instead of hiding the pet
      expect(root.dataset.rightbarRelocated).toBe('true')
      expect(root.dataset.rightbarSqueezed).toBeUndefined()
      expect(root.dataset.anchorX).toBe('left')
      expect(root.style.left).toBe('24px')

      // 2. Speech phase events show preparing -> speaking -> replay controls and close button stops speech
      window.dispatchEvent(new CustomEvent('avenlo:pet-speech-phase', {
        detail: { petId: 'avenlo-pet', generation: 1, phase: 'preparing', text: '晚上好呀大肥鱼来啦' },
      }))
      expect(bubble.dataset.visible).toBe('true')
      expect(bubble.querySelector('[data-pet-speech-bar="preparing"]')).not.toBeNull()
      expect(bubble.querySelector('[data-pet-speech-stop]')).not.toBeNull()

      bubble.querySelector<HTMLButtonElement>('[data-pet-speech-stop]')?.click()
      expect(events).toContainEqual(expect.objectContaining({
        type: 'bubble-action',
        actionId: 'stop-speech',
      }))

      window.dispatchEvent(new CustomEvent('avenlo:pet-speech-phase', {
        detail: { petId: 'avenlo-pet', generation: 1, phase: 'idle', canReplay: true },
      }))
      const replayBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-speech-replay]')
      expect(replayBtn).not.toBeNull()
      expect(replayBtn?.textContent).toBe(zh.webSpeechReplay)
      replayBtn?.click()
      expect(events).toContainEqual(expect.objectContaining({
        type: 'bubble-action',
        actionId: 'replay-speech',
      }))

      // Autoplay-blocked interactive notice with replay-speech action never renders a duplicate replay bar button
      await carrier.notice({
        petId: 'avenlo-pet',
        generation: 1,
        text: '早安呀，点我听语音！',
        priority: 'interactive',
        actions: [{ id: 'replay-speech', label: zh.webSpeechClickToPlay, primary: true }],
        ownerToken,
      })
      window.dispatchEvent(new CustomEvent('avenlo:pet-speech-phase', {
        detail: { petId: 'avenlo-pet', generation: 1, phase: 'idle', canReplay: true },
      }))
      expect(bubble.querySelectorAll('[data-pet-bubble-action="replay-speech"]')).toHaveLength(1)
      expect(bubble.querySelector('[data-pet-speech-replay]')).toBeNull()

      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toContain('padding: 12px 36px 12px 14px;')
      expect(styleSheet).toMatch(/\.avenlo-web-pet-bubble-speech-status\s*\{[^}]*font-size:\s*12px;/u)
      expect(styleSheet).toMatch(/\.avenlo-web-pet-btn\.avenlo-web-pet-bubble-speech-btn\s*\{[^}]*font-size:\s*12px;/u)

      // Close button dismisses bubble cleanly
      bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-close]')?.click()
      expect(bubble.dataset.visible).toBe('false')
      expect(events.some(e => e.type === 'bubble-action' && e.actionId === 'dismiss')).toBe(false)

      // Closing a proactive-* notice via close button emits dismiss bubble-action with noticeId
      await carrier.notice({
        petId: 'avenlo-pet',
        generation: 1,
        noticeId: 'proactive-tierb-ambient-checkin-close-test',
        text: '歇两分钟喝口水呀',
        priority: 'interactive',
        actions: [{ id: 'quick-chat', label: '打字回' }],
        ownerToken,
      })
      expect(bubble.dataset.visible).toBe('true')
      bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-close]')?.click()
      expect(bubble.dataset.visible).toBe('false')
      expect(events).toContainEqual(expect.objectContaining({
        type: 'bubble-action',
        actionId: 'dismiss',
        noticeId: 'proactive-tierb-ambient-checkin-close-test',
      }))

      // A blank/whitespace proactive-* notice does NOT overwrite activeNoticeId of an unrelated visible bubble
      events.length = 0
      await carrier.notice({
        petId: 'avenlo-pet',
        generation: 1,
        noticeId: 'explain-ordinary-1',
        text: '普通说明气泡',
        ownerToken,
      })
      await carrier.notice({
        petId: 'avenlo-pet',
        generation: 1,
        noticeId: 'proactive-tierb-ambient-checkin-blank-test',
        text: '   ',
        ownerToken,
      })
      bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-close]')?.click()
      expect(events.some(e => e.type === 'bubble-action' && e.actionId === 'dismiss')).toBe(false)

      // 3. Auto-flip below when pet is positioned near top edge of viewport
      vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
        x: 100, y: 20, left: 100, top: 20, right: 300, bottom: 220, width: 200, height: 200, toJSON: () => ({}),
      })
      await carrier.notice({ petId: 'avenlo-pet', generation: 1, text: '顶部自动下翻气泡', ownerToken })
      expect(bubble.dataset.placement).toBe('below')

      // 4. Drag persists position in localStorage; right-click context menu resets it cleanly
      stage.setPointerCapture = vi.fn()
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 120, clientY: 120 }))
      vi.advanceTimersByTime(120)
      stage.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 400, clientY: 260 }))
      vi.advanceTimersByTime(260)
      stage.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 400, clientY: 260 }))
      expect(window.localStorage.getItem('avenlo.web-pet.pos.avenlo-pet')).not.toBeNull()

      expect(menu.hidden).toBe(true)
      stage.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 280 }))
      expect(menu.hidden).toBe(false)
      const resetItem = menu.querySelector<HTMLButtonElement>('[data-pet-menu-item="reset-pos"]')!
      expect(resetItem.disabled).toBe(false)
      resetItem.click()
      expect(menu.hidden).toBe(true)
      expect(window.localStorage.getItem('avenlo.web-pet.pos.avenlo-pet')).toBeNull()

      // Toggle click sound via context menu & Escape closes menu
      stage.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 280 }))
      const soundItem = menu.querySelector<HTMLButtonElement>('[data-pet-menu-item="sound"]')!
      expect(soundItem.textContent).toBe(zh.webMenuClickSoundOff)
      soundItem.click()
      stage.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 280 }))
      expect(menu.querySelector<HTMLButtonElement>('[data-pet-menu-item="sound"]')?.textContent).toBe(zh.webMenuClickSoundOn)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(menu.hidden).toBe(true)

      // 5. File drag-and-drop emits drop-files with inlineText
      const sampleFile = new File(['hello from dropped note'], 'note.md', { type: 'text/markdown' })
      Object.defineProperty(sampleFile, 'text', { value: async () => 'hello from dropped note' })
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [sampleFile], types: ['Files'] },
      })
      stage.dispatchEvent(dropEvent)
      await Promise.resolve()
      await Promise.resolve()
      const dropEventPayload = events.find(
        (ev): ev is Extract<PetDesktopEvent, { type: 'drop-files' }> => ev.type === 'drop-files',
      )
      expect(dropEventPayload).toBeDefined()
      expect(dropEventPayload?.mode).toBe('ask')
      expect(dropEventPayload?.inlineText).toContain('hello from dropped note')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevHeight })
    }
  })

  it('anchors side-left bubbles tightly to the visible sprite edge and falls back to above when side-left crowds the composer', () => {
    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    })
    // Root wrapper is 260px wide, visible sprite hitbox sits inset inside it (54px from root left edge)
    const rootRect = mkRect(996, 530, 260, 226)
    const spriteRect = mkRect(1050, 544, 152, 168)
    // Composer sits above the pet's above-bubble area, leaving clean clearance to the left of the sprite
    const composerAbove = mkRect(280, 380, 720, 140)
    const sideChoice = resolveBubblePlacement({
      rootRect,
      spriteRect,
      composerRect: composerAbove,
      bubbleWidth: 240,
      bubbleHeight: 96,
      viewportWidth: 1280,
    })
    expect(sideChoice.placement).toBe('side-left')
    // Right edge of bubble sits 14px left of spriteRect.left (1050), i.e. rootRect.right - 1050 + 14 = 220px
    expect(sideChoice.sideRightPx).toBe(220)

    // Composer extends downward so side-left would crowd within the 16px buffer -> falls back to above (undefined)
    const composerCrowdingSide = mkRect(280, 520, 740, 160)
    const aboveFallback = resolveBubblePlacement({
      rootRect: mkRect(996, 560, 260, 196),
      spriteRect: mkRect(1050, 574, 152, 150),
      composerRect: composerCrowdingSide,
      bubbleWidth: 240,
      bubbleHeight: 96,
      viewportWidth: 1280,
    })
    expect(aboveFallback.placement).toBeUndefined()
    expect(aboveFallback.sideRightPx).toBeUndefined()
  })

  it('collapses desktop-only areas into one restrained summary in Web carrier mode while keeping web controls active', () => {
    const view = petFixture()
    const props = createTestPetPageProps(view, {
      desktopAvailable: true,
      isWebCarrier: true,
      t: translate,
    })
    render(<PetPage {...props} />)
    expect(screen.getAllByText(zh.webDesktopOnlyBadge)).toHaveLength(1)
    expect(screen.getByText(zh.webDesktopOnlySummaryTitle)).toBeTruthy()
    expect(screen.getByText('px')).toBeTruthy()
    expect(screen.getByRole('switch', { name: zh.proactiveChatFeature })).toHaveProperty('disabled', false)
    expect(screen.getByRole('switch', { name: zh.proactiveVoiceEnabled })).toHaveProperty('disabled', false)
    expect(screen.getByRole('switch', { name: zh.whisperFeature })).toHaveProperty('disabled', false)
    expect(screen.getByRole('switch', { name: zh.voiceBroadcast })).toHaveProperty('disabled', false)
    expect(screen.getByRole('switch', { name: zh.clickSound })).toHaveProperty('disabled', false)
    expect(screen.queryByRole('switch', { name: zh.systemNotify })).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.lockScreen })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: zh.x })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: zh.y })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.savePlacement })).toBeNull()
  })
})
