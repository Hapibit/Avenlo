// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createBrowserPetCarrier, type BrowserPetCarrier } from '../src/client/web-pet-carrier.ts'
import { clampDraggedBounds, resolveBubblePlacement } from '../src/client/web-pet-carrier-layout.ts'
import { WEB_PET_Z_INDEX } from '../src/client/web-pet-carrier-narrow.ts'
import * as schedule from '../src/client/schedule.ts'
import * as stageFxMod from '../src/client/web-pet-stage-fx.ts'

describe('createBrowserPetCarrier', () => {
  const DEFAULT_INNER_WIDTH = window.innerWidth
  const DEFAULT_INNER_HEIGHT = window.innerHeight
  let activeCarrier: BrowserPetCarrier | undefined

  const makeWebPetAsset = (name: string, role: 'idle' | 'action') => ({
    name,
    role,
    mime: 'video/webm' as const,
    digest: 'a'.repeat(64),
    dataBase64: Buffer.from(name, 'utf8').toString('base64'),
  })

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (!this.getAttribute('src')) return
      Object.defineProperties(this, { videoWidth: { value: 320 }, videoHeight: { value: 180 } })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })
  })

  afterEach(() => {
    activeCarrier?.dispose()
    activeCarrier = undefined
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: DEFAULT_INNER_WIDTH })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: DEFAULT_INNER_HEIGHT })
    window.localStorage.clear()
    document.body.innerHTML = ''
    document.getElementById('avenlo-web-pet-styles')?.remove()
  })

  it('returns undefined in default jsdom userAgent so headless tests stay unaffected', () => {
    expect(createBrowserPetCarrier()).toBeUndefined()
  })

  it('mounts floating 2D pet stage, emits lifecycle receipts, and shows speech bubbles in browser userAgent', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avenlo-pet-test')
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier).toBeDefined()
    if (!carrier) return

    const events: PetDesktopEvent[] = []
    const unsub = carrier.subscribe((event) => { events.push(event) })
    expect(carrier.claimOwner).toBeDefined()
    if (!carrier.claimOwner) return
    const claimed = await carrier.claimOwner({ expectedOwner: null })
    expect(claimed.ownerToken).toMatch(/^web-owner-/)

    await carrier.open({
      petId: 'avenlo-pet',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
      bounds: { x: 800, y: 500, width: 220, height: 220 },
    })
    await Promise.resolve()

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')
    expect(root).not.toBeNull()
    expect(root?.dataset.hidden).toBe('false')
    expect(events.some(event => event.type === 'ready' && event.petId === 'avenlo-pet')).toBe(true)

    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'req-1',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      ownerToken: claimed.ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('webm-bytes') },
      ],
      catalog: {
        actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await Promise.resolve()
    expect(events.some(event => event.type === 'prepared' && event.ok)).toBe(true)

    await carrier.activate({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'req-1',
      appearanceRevision: 1,
      ownerToken: claimed.ownerToken,
    })
    await Promise.resolve()
    expect(createObjectUrl).toHaveBeenCalledTimes(1)
    expect(events.some(event => event.type === 'activated')).toBe(true)

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '嗨，大肥鱼来陪你啦！',
      ownerToken: claimed.ownerToken,
    })
    const bubble = root?.querySelector<HTMLElement>('.avenlo-web-pet-bubble')
    expect(bubble?.textContent).toBe('嗨，大肥鱼来陪你啦！')
    expect(bubble?.dataset.visible).toBe('true')

    const video = root?.querySelector<HTMLVideoElement>('video')
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken: claimed.ownerToken,
      kind: 'speaking', speaking: true, level: 0.4 })
    expect(video?.style.getPropertyValue('--pet-output-level')).toBe('0.4')
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken: claimed.ownerToken,
      kind: 'speaking', speaking: false, level: 0 })
    expect(video?.style.getPropertyValue('--pet-output-level')).toBe('')
    await carrier.hide('avenlo-pet', 1, claimed.ownerToken)
    expect(root?.dataset.hidden).toBe('true')
    expect(events).toContainEqual(expect.objectContaining({ type: 'visibility-state', visible: false }))
    expect(revokeObjectUrl).toHaveBeenCalledTimes(1)
    unsub()
  })

  it('refuses a candidate when the idle video emits a decode error', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:broken')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      if (this.getAttribute('src') === 'blob:broken') queueMicrotask(() => { this.dispatchEvent(new Event('error')) })
    })
    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    await carrier.open({ generation: 1, ownerToken, visible: true })
    await carrier.present({
      generation: 1, ownerToken, requestId: 'bad-asset', appearanceId: 'bad', appearanceVersion: '1', appearanceRevision: 1,
      assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('invalid-video') }],
      catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })
    expect(events).toContainEqual(expect.objectContaining({ requestId: 'bad-asset', type: 'prepared', ok: false, reason: 'decode-error' }))
  })

  it('opens the owner todo summary and reports actual browser sleep and wake transitions', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:browser-sleep')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    await carrier.open({ generation: 1, ownerToken, visible: true })
    await carrier.present({
      generation: 1, ownerToken, requestId: 'sleep-pack', appearanceId: 'nap', appearanceVersion: '1', appearanceRevision: 1,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'nap', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('nap') },
        { name: 'rice', role: 'action', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('rice') },
      ],
      catalog: { actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: 'nap', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
        { name: 'rice', role: 'action', pool: 'baifan' },
      ], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })
    await carrier.activate({ generation: 1, ownerToken, requestId: 'sleep-pack', appearanceRevision: 1 })
    const root = document.querySelector('[data-avenlo-web-pet]')
    const sleep = root?.querySelector<HTMLButtonElement>('[data-pet-sleep]')
    const todo = root?.querySelector<HTMLButtonElement>('[data-pet-todo]')
    const feed = root?.querySelector<HTMLButtonElement>('[data-pet-feed]')
    if (!sleep || !todo || !feed || feed.hidden) throw new Error('missing browser pet actions')
    expect(events.filter(event => event.type === 'sleep-state')).toEqual([
      expect.objectContaining({ sleeping: false }),
    ])
    expect(events.find(event => event.type === 'sleep-state')).not.toHaveProperty('interactionId')
    feed.click()
    expect(events.at(-1)).toMatchObject({ type: 'action-request', name: 'rice' })
    todo.click()
    expect(events).toContainEqual(expect.objectContaining({ type: 'todo-request', request: { action: 'list' } }))
    sleep.click()
    await Promise.resolve()
    expect(events.at(-1)).toMatchObject({ type: 'sleep-state', sleeping: true, interactionId: 1 })
    sleep.click()
    await Promise.resolve()
    expect(events.at(-1)).toMatchObject({ type: 'sleep-state', sleeping: false, interactionId: 2 })
  })

  it('keeps action dock open across stage-to-dock hover transitions so call button stays clickable', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier).toBeDefined()
    if (!carrier?.claimOwner) return

    const events: PetDesktopEvent[] = []
    const unsub = carrier.subscribe((event) => { events.push(event) })
    const claimed = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({
      petId: 'avenlo-pet',
      generation: 2,
      visible: true,
      ownerToken: claimed.ownerToken,
    })
    await Promise.resolve()

    const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
    expect(styleSheet).toContain('.avenlo-web-pet-dock::before')
    expect(styleSheet).toContain('.avenlo-web-pet-root[data-dock-open="true"] .avenlo-web-pet-dock')
    expect(styleSheet).toMatch(/\.avenlo-web-pet-video\s*\{[^}]*filter:\s*url\(#avenlo-web-pet-alpha-clean\);/u)

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')
    const stage = root?.querySelector<HTMLElement>('.avenlo-web-pet-stage')
    const dock = root?.querySelector<HTMLElement>('.avenlo-web-pet-dock')
    expect(root).not.toBeNull()
    expect(stage).not.toBeNull()
    expect(dock).not.toBeNull()
    if (!root || !stage || !dock) return

    stage.dispatchEvent(new MouseEvent('pointerenter'))
    expect(root.dataset.dockOpen).toBe('true')

    stage.dispatchEvent(new MouseEvent('pointerleave'))
    vi.advanceTimersByTime(250)
    expect(root.dataset.dockOpen).toBe('true')

    dock.dispatchEvent(new MouseEvent('pointerenter'))
    vi.advanceTimersByTime(1000)
    expect(root.dataset.dockOpen).toBe('true')

    const callButton = [...dock.querySelectorAll<HTMLButtonElement>('.avenlo-web-pet-btn')]
      .find(button => button.textContent === '通话')
    expect(callButton).toBeDefined()
    callButton?.click()
    expect(events.some(event => event.type === 'call-request' && event.petId === 'avenlo-pet')).toBe(true)

    dock.dispatchEvent(new MouseEvent('pointerleave'))
    vi.advanceTimersByTime(500)
    expect(root.dataset.dockOpen).toBe('false')

    unsub()
  })

  it('anchors with CSS right/bottom before drag, clamps dragged coordinates on resize, and cleans up in dispose()', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const removeListenerSpy = vi.spyOn(window, 'removeEventListener')
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 800 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 600 })

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier).toBeDefined()
    if (!carrier?.claimOwner) return
    const claimed = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({
      petId: 'avenlo-pet',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
      bounds: { x: 554, y: 539, width: 320, height: 320 },
      home: { anchor: 'bottom-right', offsetX: 24, offsetY: 100 },
    })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')
    const stage = root?.querySelector<HTMLElement>('.avenlo-web-pet-stage')
    expect(root).not.toBeNull()
    expect(stage).not.toBeNull()
    if (!root || !stage) return

    // Undragged pet stays anchored via CSS right/bottom across viewport growth to 1440x900
    expect(root.style.right).toBe('24px')
    expect(root.style.bottom).toBe('48px')
    expect(root.style.left).toBe('auto')
    expect(root.style.top).toBe('auto')

    window.innerWidth = 1440
    window.innerHeight = 900
    window.dispatchEvent(new Event('resize'))
    expect(root.style.right).toBe('24px')
    expect(root.style.bottom).toBe('48px')
    expect(root.style.left).toBe('auto')
    expect(root.style.top).toBe('auto')

    // Dragging switches to explicit left/top pixel coordinates and clamps back inside viewport on shrink
    stage.setPointerCapture = vi.fn()
    stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 1200, clientY: 700 }))
    stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 1050, clientY: 620 }))
    stage.dispatchEvent(new MouseEvent('pointerup', { clientX: 1050, clientY: 620 }))

    expect(root.style.right).toBe('auto')
    expect(root.style.bottom).toBe('auto')
    expect(Number.parseInt(root.style.left, 10)).toBeGreaterThan(800)

    window.innerWidth = 640
    window.innerHeight = 480
    window.dispatchEvent(new Event('resize'))
    expect(Number.parseInt(root.style.left, 10)).toBeLessThanOrEqual(640 - 96 - 12)
    expect(Number.parseInt(root.style.top, 10)).toBeLessThanOrEqual(480 - 96 - 104)

    carrier.dispose()
    activeCarrier = undefined
    expect(removeListenerSpy).toHaveBeenCalledWith('resize', expect.any(Function))
    expect(document.querySelector('[data-avenlo-web-pet="avenlo-pet"]')).toBeNull()
  })

  it('uses DSH dark-mode floating tokens, hides faded bubbles from hit-testing, maps API key errors, and closes chat on Escape', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier).toBeDefined()
    if (!carrier?.claimOwner) return
    const claimed = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({
      petId: 'avenlo-pet',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
    })

    const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
    expect(styleSheet).toContain('--dsw-specific-menu')
    const bubbleRule = styleSheet.match(/\.avenlo-web-pet-bubble\s*\{[^}]*\}/u)?.[0] ?? ''
    expect(bubbleRule).toContain('background: var(--dsw-alias-bg-layer-1);')
    expect(bubbleRule).toContain('border: 0.5px solid var(--dsw-alias-border-l2);')
    expect(styleSheet).toContain('light-dark(')
    expect(styleSheet).toContain('.avenlo-web-pet-root[data-pet-theme="dark"]')
    expect(styleSheet).toContain('.avenlo-web-pet-bubble[data-visible="false"]')
    expect(styleSheet).toContain('visibility: hidden')

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')
    const bubble = root?.querySelector<HTMLElement>('.avenlo-web-pet-bubble')
    const dock = root?.querySelector<HTMLElement>('.avenlo-web-pet-dock')
    const chatBar = root?.querySelector<HTMLElement>('.avenlo-web-pet-chat')
    const chatInput = root?.querySelector<HTMLInputElement>('.avenlo-web-pet-input')
    expect(bubble?.dataset.visible).toBe('false')
    expect(chatInput?.getAttribute('aria-label')).toBe('跟搭子说句话…')

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '通话失败：Aliyun API key is not configured',
      ownerToken: claimed.ownerToken,
    })
    expect(bubble?.textContent).toBe('请先在「设置 → 语音通话」填写 API Key 哦～')
    expect(bubble?.dataset.visible).toBe('true')

    vi.advanceTimersByTime(7000)
    expect(bubble?.dataset.visible).toBe('false')

    const chatButton = [...(dock?.querySelectorAll<HTMLButtonElement>('.avenlo-web-pet-btn') ?? [])]
      .find(button => button.textContent === '对话')
    chatButton?.click()
    expect(chatBar?.dataset.open).toBe('true')

    chatInput?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(chatBar?.dataset.open).toBe('false')
  })

  it('renders cmd.kind === work states with task title, locale copy, work animations, and idle clearing', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:work-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'work-req',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: '工作状态-忙碌点按', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('busy') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: '工作状态-忙碌点按', role: 'action', pool: 'event', category: 'workStatus' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'work-req', appearanceRevision: 1, ownerToken })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
    const video = root.querySelector<HTMLVideoElement>('video')!

    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'working', task: '校对材料', ownerToken })
    expect(root.dataset.workState).toBe('working')
    expect(bubble.dataset.visible).toBe('true')
    expect(bubble.querySelector('.avenlo-web-pet-bubble-title')?.textContent).toBe('校对材料')
    expect(bubble.querySelector('.avenlo-web-pet-bubble-detail')?.textContent).toBe('处理中')
    expect(video.src).toBe('blob:work-2')

    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'waiting', ownerToken })
    expect(bubble.textContent).toBe('等待处理')
    expect(bubble.querySelector('.avenlo-web-pet-bubble-detail')).toBeNull()

    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'success', task: '整理总结', ownerToken })
    expect(bubble.querySelector('.avenlo-web-pet-bubble-title')?.textContent).toBe('整理总结')
    expect(bubble.querySelector('.avenlo-web-pet-bubble-detail')?.textContent).toBe('本轮完成')
    vi.advanceTimersByTime(7000)
    expect(bubble.dataset.visible).toBe('true')
    vi.advanceTimersByTime(3500)
    expect(bubble.dataset.visible).toBe('false')

    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'thinking', ownerToken })
    expect(bubble.textContent).toBe('思考中')
    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'idle', ownerToken })
    expect(root.dataset.workState).toBe('idle')
    expect(bubble.dataset.visible).toBe('false')
    expect(video.src).toBe('blob:work-1')
  })

  it('shows compact call controls for call notices, emits call-control events, and syncs mute state', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    let urlSeq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:call-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'call-req',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'talk', role: 'speaking', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('talk') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'talk', role: 'speaking', pool: 'event', category: 'workStatus' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'call-req', appearanceRevision: 1, ownerToken })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const callPanel = root.querySelector<HTMLElement>('[data-pet-call-panel]')!
    const callState = root.querySelector<HTMLElement>('[data-pet-call-state]')!
    const muteBtn = root.querySelector<HTMLButtonElement>('[data-pet-mute]')!
    const hangupBtn = root.querySelector<HTMLButtonElement>('[data-pet-hangup]')!
    const video = root.querySelector<HTMLVideoElement>('video')!

    expect(callPanel.dataset.open).toBe('false')
    await carrier.notice({ petId: 'avenlo-pet', generation: 1, call: 'connecting', text: '正在接通语音…', ownerToken })
    expect(callPanel.dataset.open).toBe('true')
    expect(callState.textContent).toBe('正在接通语音…')
    expect(root.querySelector('.avenlo-web-pet-bubble')?.textContent).not.toContain('正在接通语音…')

    await carrier.notice({ petId: 'avenlo-pet', generation: 1, call: 'speaking', text: '桌宠正在说话…', muted: false, ownerToken })
    expect(video.src).toBe('blob:call-2')

    muteBtn.click()
    expect(muteBtn.getAttribute('aria-pressed')).toBe('false')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'call-control',
      generation: 1,
      action: 'mute',
      petId: 'avenlo-pet',
      ownerToken,
    }))

    await carrier.notice({ petId: 'avenlo-pet', generation: 1, call: 'connected', text: '通话已静音', muted: true, ownerToken })
    expect(muteBtn.getAttribute('aria-pressed')).toBe('true')
    expect(muteBtn.textContent).toBe('取消静音')
    expect(root.querySelector('.avenlo-web-pet-bubble')?.textContent).not.toContain('通话已静音')
    expect(video.src).toBe('blob:call-1')

    hangupBtn.click()
    expect(events).toContainEqual(expect.objectContaining({
      type: 'call-control',
      generation: 1,
      action: 'hangup',
      petId: 'avenlo-pet',
      ownerToken,
    }))

    await carrier.notice({ petId: 'avenlo-pet', generation: 1, call: 'ended', text: '通话已结束。', ownerToken })
    expect(callPanel.dataset.open).toBe('false')
    expect(muteBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('restores failed chat input for retry with matching requestId without clobbering new drafts', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const chatBar = root.querySelector<HTMLFormElement>('.avenlo-web-pet-chat')!
    const chatInput = root.querySelector<HTMLInputElement>('.avenlo-web-pet-input')!

    chatInput.value = '帮我检查今天的日程'
    chatBar.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(chatInput.value).toBe('')
    expect(chatBar.dataset.open).toBe('false')

    const firstReq = events.find(event => event.type === 'input-request')
    expect(firstReq?.type).toBe('input-request')
    if (firstReq?.type !== 'input-request') return

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      chat: 'failed',
      requestId: firstReq.requestId,
      attemptId: firstReq.attemptId,
      text: '发送失败，可重试。',
      ownerToken,
    })
    expect(chatBar.dataset.open).toBe('true')
    expect(chatInput.value).toBe('帮我检查今天的日程')

    chatBar.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const inputs = events.filter((event): event is Extract<PetDesktopEvent, { type: 'input-request' }> =>
      event.type === 'input-request')
    expect(inputs).toHaveLength(2)
    expect(inputs[1]?.requestId).toBe(firstReq.requestId)
    expect(inputs[1]?.attemptId).not.toBe(firstReq.attemptId)

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      chat: 'sent',
      requestId: firstReq.requestId,
      attemptId: inputs[1]!.attemptId,
      text: '已发送到对话。',
      ownerToken,
    })

    // User sends another message and starts typing a new draft before failure arrives: draft must not be overwritten.
    chatInput.value = '第二条消息'
    chatBar.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const thirdReq = events.filter((event): event is Extract<PetDesktopEvent, { type: 'input-request' }> =>
      event.type === 'input-request')[2]!
    expect(thirdReq.requestId).not.toBe(firstReq.requestId)

    chatBar.dataset.open = 'true'
    chatInput.value = '正在编辑的新草稿'
    chatInput.dispatchEvent(new Event('input', { bubbles: true }))
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      chat: 'failed',
      requestId: thirdReq.requestId,
      attemptId: thirdReq.attemptId,
      text: '发送失败，可重试。',
      ownerToken,
    })
    expect(chatInput.value).toBe('正在编辑的新草稿')
  })

  it('handles whisper TTL countdown, timer reset on new whisper, and todo/reminder confirm + receipts', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!

    // Expired whisper is ignored
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '过期碎碎念',
      whisper: { state: 'result', requestId: 'w-expired', expiresAt: Date.now() - 10 },
      ownerToken,
    })
    expect(bubble.dataset.visible).toBe('false')

    // First whisper with 3000ms TTL, followed by second whisper resetting timer to 4000ms
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '第一条碎碎念',
      whisper: { state: 'result', requestId: 'w1', expiresAt: Date.now() + 3000 },
      ownerToken,
    })
    expect(bubble.dataset.visible).toBe('true')
    expect(bubble.textContent).toBe('第一条碎碎念')

    vi.advanceTimersByTime(2000)
    expect(bubble.dataset.visible).toBe('true')

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '第二条碎碎念',
      whisper: { state: 'result', requestId: 'w2', expiresAt: Date.now() + 4000 },
      ownerToken,
    })
    expect(bubble.textContent).toBe('第二条碎碎念')
    vi.advanceTimersByTime(2000)
    expect(bubble.dataset.visible).toBe('true')
    vi.advanceTimersByTime(2100)
    expect(bubble.dataset.visible).toBe('false')

    // Reminder notice renders confirm entry and emits reminder-receipt
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '「写周报」到点啦，记得处理',
      reminder: { action: 'show', requestId: 'rem-1', expiresAt: Date.now() + 8000 },
      ownerToken,
    })
    await Promise.resolve()
    expect(bubble.dataset.visible).toBe('true')
    expect(bubble.textContent).toContain('「写周报」到点啦，记得处理')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'reminder-receipt',
      generation: 1,
      requestId: 'rem-1',
      displayed: true,
      petId: 'avenlo-pet',
      ownerToken,
    }))
    const reminderBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-reminder-confirm="rem-1"]')!
    expect(reminderBtn).not.toBeNull()
    reminderBtn.click()
    expect(bubble.dataset.visible).toBe('false')

    // Todo notice renders action confirm button and emits todo-request update on confirm
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      text: '待办到期提醒：交周报',
      todo: {
        requestId: 'todo-notice-1',
        ok: true,
        items: [{ id: 'todo-1', text: '交周报', done: false, dueAt: Date.now() + 1000, updatedAt: 42 }],
      },
      ownerToken,
    })
    const todoBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-todo-confirm]')!
    expect(todoBtn).not.toBeNull()
    todoBtn.click()
    const todoEvent = events.find(event => event.type === 'todo-request')
    expect(todoEvent).toEqual(expect.objectContaining({
      type: 'todo-request',
      generation: 1,
      petId: 'avenlo-pet',
      ownerToken,
      request: { action: 'update', id: 'todo-1', expectedUpdatedAt: 42, patch: { done: true } },
    }))
    expect(bubble.dataset.visible).toBe('false')
  })

  it('enforces claimOwner expectedOwner CAS and rejects stale or mismatched ownerToken on all mutations', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cas-test')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')

    await expect(carrier.claimOwner({ expectedOwner: 'stale-owner' })).rejects.toThrow(/conflict/i)
    const first = await carrier.claimOwner({ expectedOwner: null })
    expect(carrier.currentOwner?.()).toBe(first.ownerToken)

    await expect(carrier.claimOwner({ expectedOwner: null })).rejects.toThrow(/conflict/i)
    await expect(carrier.claimOwner({ expectedOwner: 'other-owner' })).rejects.toThrow(/conflict/i)

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken: first.ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'r1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken: first.ownerToken,
      assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') }],
      catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'r1', appearanceRevision: 1, ownerToken: first.ownerToken })

    const wrong = 'wrong-token'
    await expect(carrier.open({ petId: 'avenlo-pet', generation: 1, visible: false, ownerToken: wrong })).rejects.toThrow(/owner/i)
    await expect(carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'r2',
      appearanceId: 'cat',
      appearanceVersion: '1',
      appearanceRevision: 2,
      ownerToken: wrong,
      assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('cat') }],
      catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })).rejects.toThrow(/owner/i)
    await expect(carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'r2', appearanceRevision: 2, ownerToken: wrong }))
      .rejects.toThrow(/owner/i)
    await expect(carrier.discard({ petId: 'avenlo-pet', generation: 1, requestId: 'r1', appearanceRevision: 1, ownerToken: wrong }))
      .rejects.toThrow(/owner/i)
    await expect(carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'working', ownerToken: wrong }))
      .rejects.toThrow(/owner/i)
    await expect(carrier.notice({ petId: 'avenlo-pet', generation: 1, text: '篡改气泡', ownerToken: wrong }))
      .rejects.toThrow(/owner/i)
    await expect(carrier.hide('avenlo-pet', 1, wrong)).rejects.toThrow(/owner/i)
    await expect(carrier.hide('avenlo-pet')).rejects.toThrow(/owner/i)

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    expect(root.dataset.hidden).toBe('false')
    expect(root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')?.dataset.visible).toBe('false')
    expect(revokeSpy).not.toHaveBeenCalled()

    // Valid owner transfer revokes prior owner token
    const second = await carrier.claimOwner({ expectedOwner: first.ownerToken })
    expect(second.ownerToken).not.toBe(first.ownerToken)
    await expect(carrier.open({ petId: 'avenlo-pet', generation: 2, visible: true, ownerToken: first.ownerToken })).rejects.toThrow(/owner/i)
    await carrier.open({ petId: 'avenlo-pet', generation: 2, visible: true, ownerToken: second.ownerToken })
    expect(document.querySelector('[data-avenlo-web-pet="avenlo-pet"]')).not.toBeNull()
  })

  it('caches Blob URLs by assetId across action switches and revokes stale URLs on appearance swap and dispose', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    let urlCounter = 0
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:cached-${++urlCounter}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'app-1',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('fish-idle') },
        { name: 'wave', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('fish-wave') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'wave', role: 'action', pool: 'click' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'app-1', appearanceRevision: 1, ownerToken })
    expect(createSpy).toHaveBeenCalledTimes(1)

    const video = document.querySelector<HTMLVideoElement>('video')!
    expect(video.src).toBe('blob:cached-1')

    const playWave = (commandId: string) => carrier.command({
      kind: 'play',
      petId: 'avenlo-pet',
      generation: 1,
      appearanceId: 'fish',
      appearanceVersion: '1',
      name: 'wave',
      ownerToken,
      identity: {
        sessionId: 's1' as never,
        petId: 'avenlo-pet' as never,
        playbackId: `pb-${commandId}` as never,
        commandId: commandId as never,
        appearanceRevision: 1,
        rendererGeneration: 1,
      },
    })

    await playWave('cmd-1')
    expect(video.src).toBe('blob:cached-2')
    expect(createSpy).toHaveBeenCalledTimes(2)

    await carrier.command({ kind: 'stop', petId: 'avenlo-pet', generation: 1, commandId: 'cmd-1', ownerToken })
    expect(video.src).toBe('blob:cached-1')
    expect(createSpy).toHaveBeenCalledTimes(2)

    await playWave('cmd-2')
    expect(video.src).toBe('blob:cached-2')
    expect(createSpy).toHaveBeenCalledTimes(2)
    expect(revokeSpy).not.toHaveBeenCalled()

    // Replacing appearance revokes all obsolete URLs from appearance 1
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'app-2',
      appearanceId: 'cat',
      appearanceVersion: '1',
      appearanceRevision: 2,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('cat-idle') },
      ],
      catalog: {
        actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'app-2', appearanceRevision: 2, ownerToken })
    expect(revokeSpy).toHaveBeenCalledTimes(2)
    expect(revokeSpy).toHaveBeenCalledWith('blob:cached-1')
    expect(revokeSpy).toHaveBeenCalledWith('blob:cached-2')
    expect(createSpy).toHaveBeenCalledTimes(3)
    expect(video.src).toBe('blob:cached-3')

    carrier.dispose()
    activeCarrier = undefined
    expect(revokeSpy).toHaveBeenCalledTimes(3)
    expect(revokeSpy).toHaveBeenCalledWith('blob:cached-3')
  })

  it('avoids open right sidebar via ResizeObserver and MutationObserver unless user dragged or mobile compact, and disconnects on dispose', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })

    const observed = new Set<Element>()
    const disconnectSpy = vi.fn(() => { observed.clear() })
    const mutationDisconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect')
    let triggerResize!: (entries: { target: Element; width: number }[]) => void
    class MockResizeObserver {
      private readonly cb: (entries: ResizeObserverEntry[], observer: ResizeObserver) => void
      constructor(cb: (entries: ResizeObserverEntry[], observer: ResizeObserver) => void) {
        this.cb = cb
        triggerResize = (entries) => {
          const formatted = entries.map((entry): ResizeObserverEntry => ({
            target: entry.target,
            contentRect: {
              x: 0,
              y: 0,
              width: entry.width,
              height: 900,
              top: 0,
              right: entry.width,
              bottom: 900,
              left: 0,
              toJSON: () => ({}),
            },
            borderBoxSize: [],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
          }))
          this.cb(formatted, this)
        }
      }
      observe(target: Element) { observed.add(target) }
      unobserve(target: Element) { observed.delete(target) }
      disconnect() { disconnectSpy() }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    try {
      const frame = document.createElement('div')
      const rightbarCol = document.createElement('div')
      rightbarCol.setAttribute('data-rightbar-col', '')
      const panel = document.createElement('div')
      panel.setAttribute('data-sidebar-right-panel', 'push')
      panel.setAttribute('data-sidebar-right-open', '')
      let rightbarWidth = 420
      vi.spyOn(rightbarCol, 'getBoundingClientRect').mockImplementation(() => ({
        x: 1020,
        y: 0,
        left: 1020,
        top: 0,
        right: 1440,
        bottom: 900,
        width: rightbarWidth,
        height: 900,
        toJSON: () => ({}),
      }))
      rightbarCol.appendChild(panel)
      frame.appendChild(rightbarCol)
      document.body.appendChild(frame)

      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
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
      expect(observed.has(rightbarCol)).toBe(true)
      expect(root.style.right).toBe(`${String(24 + 420 + 12)}px`)

      // ResizeObserver width change updates right offset live
      rightbarWidth = 320
      triggerResize([{ target: rightbarCol, width: 320 }])
      expect(root.style.right).toBe(`${String(24 + 320 + 12)}px`)

      // Clamps inside narrow desktop viewport without pushing past left edge
      window.innerWidth = 800
      rightbarWidth = 560
      triggerResize([{ target: rightbarCol, width: 560 }])
      expect(root.style.right).toBe(`${String(800 - 260 - 12)}px`)
      window.innerWidth = 1440

      // Collapsing rightbar returns pet to base offset
      rightbarWidth = 0
      frame.setAttribute('data-rightbar-collapsed', '')
      panel.removeAttribute('data-sidebar-right-open')
      await Promise.resolve()
      await Promise.resolve()
      expect(root.style.right).toBe('24px')

      // Re-opening rightbar restores avoidance
      rightbarWidth = 380
      frame.removeAttribute('data-rightbar-collapsed')
      panel.setAttribute('data-sidebar-right-open', '')
      await Promise.resolve()
      await Promise.resolve()
      expect(root.style.right).toBe(`${String(24 + 380 + 12)}px`)

      // Compact mobile viewport keeps mobile override without rightbar offset
      window.innerWidth = 390
      window.dispatchEvent(new Event('resize'))
      expect(root.style.right).toBe('16px')
      window.innerWidth = 1440
      window.dispatchEvent(new Event('resize'))
      expect(root.style.right).toBe(`${String(24 + 380 + 12)}px`)

      // Manual drag keeps user coordinates when rightbar changes
      stage.setPointerCapture = vi.fn()
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 900, clientY: 700 }))
      stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 600, clientY: 500 }))
      stage.dispatchEvent(new MouseEvent('pointerup', { clientX: 600, clientY: 500 }))
      const draggedLeft = root.style.left
      const draggedTop = root.style.top
      expect(root.style.right).toBe('auto')

      rightbarWidth = 480
      triggerResize([{ target: rightbarCol, width: 480 }])
      expect(root.style.right).toBe('auto')
      expect(root.style.left).toBe(draggedLeft)
      expect(root.style.top).toBe(draggedTop)

      carrier.dispose()
      activeCarrier = undefined
      expect(disconnectSpy).toHaveBeenCalled()
      expect(mutationDisconnectSpy).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('enforces tabular numerals, fine-pointer hover guard, and opacity-only reduced-motion transitions', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    expect(carrier?.claimOwner).toBeDefined()
    if (!carrier?.claimOwner) return
    const claimed = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({
      petId: 'avenlo-pet',
      generation: 1,
      visible: true,
      ownerToken: claimed.ownerToken,
    })
    const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
    expect(styleSheet).toContain('font-variant-numeric: tabular-nums')
    expect(styleSheet).toContain('@media (hover: hover) and (pointer: fine)')
    expect(styleSheet).not.toContain('font-style: italic')
    const reducedIndex = styleSheet.indexOf('@media (prefers-reduced-motion: reduce)')
    expect(reducedIndex).toBeGreaterThan(-1)
    const reducedBlock = styleSheet.slice(reducedIndex)
    expect(reducedBlock).toContain('transform: none')
    expect(reducedBlock).toContain('opacity 120ms ease-out')
  })

  it('uses an inner hitbox inside a pass-through stage, dims under mobile sidebar overlay, and avoids overlapping composer', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => ({
      x: 320,
      y: 660,
      left: 320,
      right: 1080,
      top: 660,
      bottom: 780,
      width: 760,
      height: 120,
      toJSON: () => ({}),
    })
    document.body.appendChild(composer)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) return
      const claimed = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken: claimed.ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')
      expect(hitbox).not.toBeNull()
      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toContain('.avenlo-web-pet-stage')
      expect(styleSheet).toContain('.avenlo-web-pet-hitbox')
      expect(styleSheet).toContain('body:has([data-sidebar-overlay]) .avenlo-web-pet-root')

      hitbox?.dispatchEvent(new MouseEvent('pointerenter'))
      expect(root.dataset.dockOpen).toBe('true')
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(800 - 660 + 52)
    } finally {
      composer.remove()
    }
  })

  it('emits cancelled receipt on stop and failed receipt on video.play() reject while unlocking subsequent actions', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    let urlCounter = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:play-stop-${++urlCounter}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'pack-receipts',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'wave', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('wave') },
        { name: 'dance', role: 'action', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('dance') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'wave', role: 'action', pool: 'click' },
          { name: 'dance', role: 'action', pool: 'click' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'pack-receipts', appearanceRevision: 1, ownerToken })

    const video = document.querySelector<HTMLVideoElement>('video')!
    expect(video.src).toBe('blob:play-stop-1')

    const makeIdentity = (commandId: string) => ({
      sessionId: 's-play' as never,
      petId: 'avenlo-pet' as never,
      playbackId: `pb-${commandId}` as never,
      commandId: commandId as never,
      appearanceRevision: 1,
      rendererGeneration: 1,
    })

    // 1. Play -> stop emits 'cancelled' receipt with full identity and returns to idle loop.
    await carrier.command({
      kind: 'play',
      petId: 'avenlo-pet',
      generation: 1,
      appearanceId: 'fish',
      appearanceVersion: '1',
      name: 'wave',
      ownerToken,
      identity: makeIdentity('cmd-stop-1'),
    })
    await Promise.resolve()

    await carrier.command({
      kind: 'stop',
      petId: 'avenlo-pet',
      generation: 1,
      commandId: 'cmd-stop-1',
      ownerToken,
    })

    const receiptsFor = (commandId: string) => events
      .filter((event): event is Extract<PetDesktopEvent, { type: 'receipt' }> => event.type === 'receipt')
      .filter(event => String(event.report.commandId) === commandId)
      .map(event => event.report.status)

    expect(receiptsFor('cmd-stop-1')).toEqual(['playing', 'cancelled'])
    expect(video.src).toBe('blob:play-stop-1')

    // 2. video.play() reject emits 'failed', falls back to idle loop, and unlocks subsequent actions.
    playSpy.mockRejectedValueOnce(new Error('NotAllowedError: play blocked'))
    await carrier.command({
      kind: 'play',
      petId: 'avenlo-pet',
      generation: 1,
      appearanceId: 'fish',
      appearanceVersion: '1',
      name: 'wave',
      ownerToken,
      identity: makeIdentity('cmd-fail-2'),
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(receiptsFor('cmd-fail-2')).toEqual(['failed'])
    expect(video.src).toBe('blob:play-stop-1')

    // 3. Subsequent play command executes and finishes cleanly without deadlock.
    await carrier.command({
      kind: 'play',
      petId: 'avenlo-pet',
      generation: 1,
      appearanceId: 'fish',
      appearanceVersion: '1',
      name: 'dance',
      ownerToken,
      identity: makeIdentity('cmd-ok-3'),
    })
    await Promise.resolve()
    expect(video.src).toBe('blob:play-stop-3')
    video.onended?.(new Event('ended'))
    expect(receiptsFor('cmd-ok-3')).toEqual(['playing', 'ended'])
    expect(video.src).toBe('blob:play-stop-1')
  })

  it('supports 2-chip interactive bubbles with hover pause, priority lock, 3-click petting reflex, and autonomous idle loop', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-24T14:00:00Z') })
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    let reducedMotion = false
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:living-web')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'videoWidth', { configurable: true, value: 256 })
      Object.defineProperty(this, 'videoHeight', { configurable: true, value: 256 })
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })

    const carrier = createBrowserPetCarrier()
    expect(carrier).toBeDefined()
    if (!carrier) return
    activeCarrier = carrier
    const events: PetDesktopEvent[] = []
    carrier.subscribe((ev) => { events.push(ev) })
    const { ownerToken } = await carrier.claimOwner?.({ expectedOwner: null }) ?? { ownerToken: 'tok' }
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    const presentPromise = carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'prep-living',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: 'pat', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('pat') },
        { name: 'stretch', role: 'action', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('stretch') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'pat', role: 'action', pool: 'click' },
          { name: 'stretch', role: 'action', pool: 'category', category: '开心互动' },
        ],
        scheduler: { top: { idle: 5, turn: 0, move: 0 }, categories: { 开心互动: 80 }, action: 95 },
      },
    })
    await vi.advanceTimersByTimeAsync(10)
    await presentPromise
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'prep-living', appearanceRevision: 1, ownerToken })

    const bubble = document.querySelector<HTMLElement>('.avenlo-web-pet-bubble')
    const stage = document.querySelector<HTMLElement>('.avenlo-web-pet-stage')
    expect(bubble).not.toBeNull()
    expect(stage).not.toBeNull()
    if (!bubble || !stage) return
    stage.setPointerCapture = vi.fn()

    // 1. Interactive 2-chip notice + hover pause + priority lock against transient work bubbles
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      noticeId: 'n-1',
      sessionId: 's-interactive',
      priority: 'interactive',
      text: '这个概念需要聊聊吗？',
      actions: [
        { id: 'quick-chat', label: '聊两句', primary: true },
        { id: 'dismiss', label: '继续' },
      ],
    })
    const chips = bubble.querySelectorAll<HTMLButtonElement>('[data-pet-bubble-action]')
    expect(chips).toHaveLength(2)

    // Hover pauses expiry beyond 12s; transient work command does NOT clobber active interactive bubble
    bubble.dispatchEvent(new PointerEvent('pointerenter'))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(bubble.dataset.visible).toBe('true')
    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'working', ownerToken })
    expect(bubble.textContent).toContain('这个概念需要聊聊吗？')
    await carrier.command({ kind: 'work', petId: 'avenlo-pet', generation: 1, state: 'idle', ownerToken })

    // Pointer leave resumes 2500ms timer; clicking 'quick-chat' opens chat bar and emits bubble-action
    bubble.dispatchEvent(new PointerEvent('pointerleave'))
    chips[0]?.click()
    expect(document.querySelector<HTMLElement>('.avenlo-web-pet-chat')?.dataset.open).toBe('true')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'bubble-action',
      generation: 1,
      actionId: 'quick-chat',
      noticeId: 'n-1',
      sessionId: 's-interactive',
    }))

    // 2. 3 gentle clicks within 4s -> petting gesture emitted once, 30s cooldown enforced
    const clickStage = (pointerId: number) => {
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId, clientX: 50, clientY: 50 }))
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId, clientX: 50, clientY: 50 }))
    }
    clickStage(1)
    clickStage(2)
    clickStage(3)
    const gesturesAfterFirst3 = events.filter(e => e.type === 'gesture')
    expect(gesturesAfterFirst3).toHaveLength(1)
    expect(gesturesAfterFirst3[0]).toMatchObject({ type: 'gesture', kind: 'petting', gestureId: 1 })

    clickStage(4)
    clickStage(5)
    clickStage(6)
    expect(events.filter(e => e.type === 'gesture' && e.kind === 'petting')).toHaveLength(1)
    expect(events.filter(e => e.type === 'gesture' && e.kind === 'tail-slap')).toHaveLength(1)

    // 3. Autonomous idle loop modulates with companion-state and pauses when reduced-motion is enabled
    await carrier.command({
      kind: 'companion-state',
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      mood: { energy: 0.9, warmth: 0.85, calm: 0.7 },
      resting: 'awake',
    })
    vi.spyOn(Math, 'random').mockReturnValue(0.8)
    await vi.advanceTimersByTimeAsync(33_000)
    reducedMotion = true
    await carrier.command({
      kind: 'companion-state',
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      resting: 'awake',
    })

    // 4. Explain reaction plays cheerful clip and pre-fills draft on quick-chat chip click
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      text: '「递归栈」有点绕？慢下来一起看~',
      noticeId: 'n-exp-draft',
      priority: 'interactive',
      reaction: 'aha',
      actions: [
        { id: 'quick-chat', label: '聊两句', primary: true, draft: '关于「递归栈」（尾递归优化），能再拆解一下吗？' },
        { id: 'dismiss', label: '继续' },
      ],
    })
    const draftChip = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="quick-chat"]')
    const chatInput = document.querySelector<HTMLInputElement>('.avenlo-web-pet-input')
    if (chatInput) chatInput.value = ''
    draftChip?.click()
    expect(chatInput?.value).toBe('关于「递归栈」（尾递归优化），能再拆解一下吗？')
  })

  it('tracks voice-reply hold release across DOM replacement, uses >=50s TTL for voice capture bubbles, and clears on empty notice', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:voice-web')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve())
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
      queueMicrotask(() => { this.dispatchEvent(new Event('loadeddata')) })
    })

    const carrier = createBrowserPetCarrier()
    expect(carrier).toBeDefined()
    if (!carrier) return
    activeCarrier = carrier
    const events: PetDesktopEvent[] = []
    carrier.subscribe((ev) => { events.push(ev) })
    const { ownerToken } = await carrier.claimOwner?.({ expectedOwner: null }) ?? { ownerToken: 'tok' }
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    const presentPromise = carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'prep-voice-web',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') }],
      catalog: { actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} } },
    })
    await vi.advanceTimersByTimeAsync(10)
    await presentPromise
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'prep-voice-web', appearanceRevision: 1, ownerToken })

    const styles = document.head.querySelectorAll('style')
    const combinedCss = [...styles].map(el => el.textContent).join('\n')
    expect(combinedCss).toContain('flex-wrap: wrap')

    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      priority: 'interactive',
      text: '按住我说话呀',
      actions: [
        { id: 'voice-reply', label: '语音回复', primary: true },
        { id: 'quick-chat', label: '打字回' },
        { id: 'start-call', label: '连续通话' },
      ],
    })
    const bubble = document.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
    const holdBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
    expect(holdBtn.title).not.toContain('Alt+Space')

    holdBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 33 }))
    await vi.advanceTimersByTimeAsync(190)
    expect(events).toContainEqual(expect.objectContaining({ type: 'ptt-voice', active: true }))

    // Replacing bubble DOM while hold is active fires lostpointercapture on detached button -> must NOT drop hold
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      priority: 'interactive',
      text: '正在听你说，松开即发送…',
      actions: [{ id: 'voice-reply-cancel', label: '取消' }],
    })
    expect(holdBtn.isConnected).toBe(false)
    holdBtn.dispatchEvent(new Event('lostpointercapture'))
    expect(events.filter(ev => ev.type === 'ptt-voice' && !ev.active)).toHaveLength(0)

    // Voice capture bubble remains visible past 12s
    await vi.advanceTimersByTimeAsync(20_000)
    expect(bubble.dataset.visible).toBe('true')

    // Wrong pointerId ignored; matching pointerId on window emits active:false
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 44 }))
    expect(events.filter(ev => ev.type === 'ptt-voice' && !ev.active)).toHaveLength(0)
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 33 }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'ptt-voice', active: false }))

    // Empty notice clears bubble cleanly (including empty actions array)
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      text: '',
      actions: [],
    })
    expect(bubble.dataset.visible).toBe('false')
  })

  it('handles chat-affect clips, preserves full companion-state fields, and excludes angry click from friendly chooseClick', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) =>
      `blob:size-${String('size' in obj ? obj.size : 0)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve())
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const carrier = createBrowserPetCarrier()
    expect(carrier).toBeDefined()
    if (!carrier) return
    activeCarrier = carrier
    const { ownerToken } = await carrier.claimOwner?.({ expectedOwner: null }) ?? { ownerToken: 'tok' }
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    const presentPromise = carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'prep-affect-web',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: btoa('idle') },
        { name: '点击回应-元气挥手', role: 'action', mime: 'video/webm', digest: 'b'.repeat(64), dataBase64: btoa('wave1') },
        { name: '点击回应-傲娇生气', role: 'action', mime: 'video/webm', digest: 'c'.repeat(64), dataBase64: btoa('angry1') },
        { name: '点击回应-开心跃动', role: 'action', mime: 'video/webm', digest: 'd'.repeat(64), dataBase64: btoa('happy12') },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: '点击回应-元气挥手', role: 'action', pool: 'click' },
          { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
          { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await vi.advanceTimersByTimeAsync(10)
    await presentPromise
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'prep-affect-web', appearanceRevision: 1, ownerToken })

    // Partial companion-state update merges incrementally without wiping petName/mood/vitals/silent
    const modulateSpy = vi.spyOn(schedule, 'modulateSchedulerConfig')
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      kind: 'companion-state',
      petName: '泡泡鱼',
      mood: { energy: 0.9, warmth: 0.85, calm: 0.8 },
      vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.15 },
      silent: true,
    })
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      kind: 'companion-state',
      activity: '写代码中',
    })
    await vi.advanceTimersByTimeAsync(33_000)
    expect(modulateSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        petName: '泡泡鱼',
        mood: { energy: 0.9, warmth: 0.85, calm: 0.8 },
        vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.15 },
        silent: true,
        activity: '写代码中',
      }),
    )
    // Subsequent partial update preserves previously merged fields while updating anger/moodLabel/silent
    await carrier.command({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      kind: 'companion-state',
      anger: 0.45,
      moodLabel: '开心',
      vibePreset: 'normal-buddy',
      fullscreenSuppressed: false,
      silent: false,
      resting: 'awake',
    })
    modulateSpy.mockClear()
    await vi.advanceTimersByTimeAsync(33_000)
    expect(modulateSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        petName: '泡泡鱼',
        mood: { energy: 0.9, warmth: 0.85, calm: 0.8 },
        vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.15 },
        activity: '写代码中',
        anger: 0.45,
        moodLabel: '开心',
        vibePreset: 'normal-buddy',
        fullscreenSuppressed: false,
        silent: false,
        resting: 'awake',
      }),
    )

    const video = document.querySelector<HTMLVideoElement>('.avenlo-web-pet-stage video')!
    const stage = document.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
    stage.setPointerCapture = vi.fn()

    // chat-affect plays matching affect clip (7-byte payload -> blob:size-7)
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken, kind: 'chat-affect', mood: 'happy', intensity: 0.8 })
    expect(video.src).toBe('blob:size-7')
    video.onended?.(new Event('ended'))
    expect(video.src).toBe('blob:size-4')

    // Friendly stage clicks always pick a friendly click and never 点击回应-傲娇生气 (blob:size-6)
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(6500)
      stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 10 + i }))
      stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 10 + i }))
      expect(['blob:size-5', 'blob:size-7']).toContain(video.src)
      expect(video.src).not.toBe('blob:size-6')
      video.onended?.(new Event('ended'))
    }
  })

  it('recovers idle loop after soft-sleep wake, call end, stop, play end, and terminal work; handles chat timeout, reaction, and observe-once', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    let seq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(
      (blob: Blob | MediaSource) => `blob:rec-${String(++seq)}-${blob instanceof Blob ? String(blob.size) : '0'}`,
    )
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})

    const carrier = createBrowserPetCarrier()
    expect(carrier).toBeDefined()
    if (!carrier) return
    activeCarrier = carrier
    const events: PetDesktopEvent[] = []
    carrier.subscribe((event) => { events.push(event) })
    const { ownerToken } = await carrier.claimOwner?.({ expectedOwner: null }) ?? { ownerToken: 'tok' }
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    const presentPromise = carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      requestId: 'prep-recover',
      appearanceId: 'fish',
      appearanceVersion: '1',
      appearanceRevision: 1,
      ownerToken,
      assets: [
        { name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: btoa('i'), digest: '1'.repeat(64) },
        { name: 'wave', role: 'action', mime: 'video/webm', dataBase64: btoa('wa'), digest: '2'.repeat(64) },
        { name: 'sleep-loop', role: 'action', mime: 'video/webm', dataBase64: btoa('slp'), digest: '3'.repeat(64) },
        { name: '开心欢呼', role: 'action', mime: 'video/webm', dataBase64: btoa('aha!'), digest: '4'.repeat(64) },
      ],
      catalog: {
        actions: [
          { name: 'idle', role: 'idle', pool: 'idle' },
          { name: 'wave', role: 'action', pool: 'category', category: 'play' },
          { name: 'sleep-loop', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
          { name: '开心欢呼', role: 'action', pool: 'category', category: 'play' },
        ],
        scheduler: { top: { idle: 0, turn: 0, move: 0 }, categories: { play: 100 } },
      },
    })
    await vi.advanceTimersByTimeAsync(10)
    await presentPromise
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, requestId: 'prep-recover', appearanceRevision: 1, ownerToken })
    await vi.advanceTimersByTimeAsync(10)

    const video = document.querySelector<HTMLVideoElement>('.avenlo-web-pet-stage video')
    expect(video).not.toBeNull()
    if (video === null) return

    // 1. Soft-sleep disables dock quick buttons and waking via sleep button clears softSleeping and resumes idle loop
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken, kind: 'soft-sleep', sleeping: true })
    const dockButtons = [...document.querySelectorAll<HTMLButtonElement>('.avenlo-web-pet-dock button')]
    const chatDockBtn = dockButtons.find(btn => btn.textContent === 'Chat')
    const sleepDockBtn = document.querySelector<HTMLButtonElement>('[data-pet-sleep]')
    const hideDockBtn = dockButtons.find(btn => btn.textContent === 'Hide')
    expect(chatDockBtn?.disabled).toBe(true)
    expect(hideDockBtn?.disabled).toBe(false)
    sleepDockBtn?.click()
    await vi.advanceTimersByTimeAsync(33_000)
    expect(events).toContainEqual(expect.objectContaining({ type: 'sleep-state', sleeping: false }))

    // 2. Call end and terminal work without clip reset workState and re-arm idle loop
    await carrier.notice({ petId: 'avenlo-pet', generation: 1, ownerToken, call: 'connected', text: 'In call' })
    await carrier.notice({ petId: 'avenlo-pet', generation: 1, ownerToken, call: 'ended', text: 'Call ended.' })
    await carrier.command({ petId: 'avenlo-pet', generation: 1, ownerToken, kind: 'work', state: 'success', task: 'Done' })
    const root = document.querySelector<HTMLElement>('.avenlo-web-pet-root')
    expect(root?.dataset.workState).toBe('idle')

    // 3. Normal notice carrying reaction triggers reaction clip
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      priority: 'normal',
      text: 'Found it',
      reaction: 'aha',
    })
    expect(video.src).toContain('-4')
    video.onended?.(new Event('ended'))

    // 4. Interactive notice with observe-once opens chatBar and forwards draft
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      priority: 'interactive',
      noticeId: 'obs-1',
      text: 'Want me to check?',
      actions: [{ id: 'observe-once', label: 'Look once', primary: true, draft: 'Check this error' }],
    })
    const obsChip = document.querySelector<HTMLButtonElement>('[data-pet-bubble-action="observe-once"]')
    obsChip?.click()
    const chatBar = document.querySelector<HTMLFormElement>('.avenlo-web-pet-chat')
    const chatInput = document.querySelector<HTMLInputElement>('.avenlo-web-pet-input')
    expect(chatBar?.dataset.open).toBe('true')
    expect(chatInput?.value).toBe('Check this error')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'bubble-action',
      actionId: 'observe-once',
      draft: 'Check this error',
    }))

    // 5. Chat submit timeout surfaces bubble notice
    chatBar?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await vi.advanceTimersByTimeAsync(120_000)
    const bubble = document.querySelector<HTMLElement>('.avenlo-web-pet-bubble')
    expect(bubble?.textContent).toContain('Send timed out')

    // 6. Bubble capsule (green/dark) renders in Web carrier and ask-file chip opens chat bar with draft
    if (chatInput) chatInput.value = ''
    await carrier.notice({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      text: '桌面上新落了「报销.pdf」',
      priority: 'interactive',
      capsule: { tone: 'green', label: '新文件' },
      actions: [
        { id: 'ask-file', label: '聊聊文件', draft: '帮我看看报销.pdf' },
      ],
    })
    const capsule = bubble?.querySelector<HTMLElement>('[data-pet-bubble-capsule="green"]')
    expect(capsule?.textContent).toBe('新文件')
    const askFileBtn = bubble?.querySelector<HTMLButtonElement>('[data-pet-bubble-action="ask-file"]')
    expect(askFileBtn).not.toBeNull()
    askFileBtn!.click()
    expect(chatBar?.dataset.open).toBe('true')
    expect(chatInput?.value).toBe('帮我看看报销.pdf')

    // 7. call: 'speaking' notice does not interrupt an active non-idle action clip
    video.onended?.(new Event('ended'))
    const beforeCallSrc = video.src
    await carrier.notice({ petId: 'avenlo-pet', generation: 1, ownerToken, reaction: 'aha', text: '发现啦！' })
    const reactionSrc = video.src
    expect(reactionSrc).not.toBe(beforeCallSrc)
    await carrier.notice({ petId: 'avenlo-pet', generation: 1, ownerToken, call: 'speaking', text: '正在说话…' })
    expect(video.src).toBe(reactionSrc)
  })

  it('clamps mobile drag without left-jumping, avoids composer on mobile, supports hitbox/hold-chip keyboard & focusin pause, and guards IME/cooldown', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 667 })

    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => ({
      x: 12,
      y: 500,
      left: 12,
      right: 363,
      top: 500,
      bottom: 655,
      width: 351,
      height: 155,
      toJSON: () => ({}),
    })
    document.body.appendChild(composer)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const events: PetDesktopEvent[] = []
      carrier.subscribe((event) => { events.push(event) })
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 16, offsetY: 76 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!

      // 1. Mobile avoids [data-composer-card] instead of staying at baseBottom (76px)
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(667 - 500 + 12)

      // 2. Mobile drag stays on right half (does not jump left to 103px) and updates dataset.anchorX dynamically
      stage.getBoundingClientRect = () => ({
        x: 280, y: 340, left: 280, right: 360, top: 340, bottom: 420, width: 80, height: 80, toJSON: () => ({}),
      })
      stage.setPointerCapture = vi.fn()
      stage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 300, clientY: 360 }))
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 310, clientY: 360 }))
      expect(Number.parseInt(root.style.left, 10)).toBeGreaterThan(200)
      expect(root.dataset.anchorX).toBe('right')
      stage.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, button: 0, clientX: 40, clientY: 360 }))
      expect(root.dataset.anchorX).toBe('left')
      stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 40, clientY: 360 }))

      // 3. Hitbox has button semantics + keyboard Enter/Space activation
      expect(hitbox.tabIndex).toBe(0)
      expect(hitbox.getAttribute('role')).toBe('button')
      root.dataset.dockOpen = 'false'
      hitbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(root.dataset.dockOpen).toBe('true')

      // 4. Dock whisper button prevents same-frame double-click spam via cooldown
      const whisperBtn = [...root.querySelectorAll<HTMLButtonElement>('.avenlo-web-pet-dock .avenlo-web-pet-btn')]
        .find(btn => btn.textContent === '碎碎念' || btn.textContent === 'Whisper')!
      whisperBtn.click()
      whisperBtn.click()
      expect(events.filter(ev => ev.type === 'whisper-request')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(550)
      expect(whisperBtn.disabled).toBe(false)

      // 5. Chat bar IME composition guards Escape & Enter submit
      const chatBar = root.querySelector<HTMLFormElement>('.avenlo-web-pet-chat')!
      const chatInput = root.querySelector<HTMLInputElement>('.avenlo-web-pet-input')!
      chatBar.dataset.open = 'true'
      chatInput.value = 'zhongwen'
      chatInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      const escComposing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      Object.defineProperty(escComposing, 'keyCode', { value: 229 })
      chatInput.dispatchEvent(escComposing)
      expect(chatBar.dataset.open).toBe('true')
      chatBar.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      expect(events.filter(ev => ev.type === 'input-request')).toHaveLength(0)
      chatInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))

      // 6. Bubble has role="status", pauses auto-hide on focusin, and supports Space hold-to-speak on voice-reply
      expect(bubble.getAttribute('role')).toBe('status')
      await carrier.notice({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        text: '按住说话试试',
        priority: 'interactive',
        actions: [{ id: 'voice-reply', label: '按住说话' }],
      })
      const voiceBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="voice-reply"]')!
      bubble.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(bubble.dataset.visible).toBe('true')

      voiceBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
      await vi.advanceTimersByTimeAsync(200)
      expect(events).toContainEqual(expect.objectContaining({ type: 'ptt-voice', active: true }))
      voiceBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true }))
      expect(events).toContainEqual(expect.objectContaining({ type: 'ptt-voice', active: false }))

      bubble.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(9_000)
      expect(bubble.dataset.visible).toBe('false')
    } finally {
      composer.remove()
    }
  })

  it('fits landscape 16:9 videos tightly without vertical dead air, uses a 4-column glass dock card without double borders, and scopes video filter to speaking state', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
    const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''

    expect(styleSheet).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))')
    expect(styleSheet).toContain('.avenlo-web-pet-video[data-speaking="true"]')
    expect(styleSheet).toContain('.avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-stage')
    expect(styleSheet).toContain('filter: url(#avenlo-web-pet-alpha-clean)')
    expect(styleSheet).toMatch(/\.avenlo-web-pet-bubble,\s*\.avenlo-web-pet-dock,[\s\S]*?border:\s*0;/u)
    expect(document.getElementById('avenlo-web-pet-alpha-clean')).not.toBeNull()

    // 16:9 landscape clip activates compact aspect-ratio stage.
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(root.dataset.landscapeStage).toBe('true')
    expect(root.style.getPropertyValue('--avenlo-pet-aspect')).toBe('0.5625')

    // 1:1 square custom clip restores default square stage.
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 360 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 })
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(root.dataset.landscapeStage).toBeUndefined()
    expect(root.style.getPropertyValue('--avenlo-pet-aspect')).toBe('')
  })

  it('plays offline Xiaoyi Whale Girl MP3 voice pack for click/feed/sleep/wake respecting clickSound, interrupts active clips for instant 3-phase sleep, and supports 3-treat continuous feeding with playful copy', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => `blob:rich-${String((blob as Blob).size)}-${Math.random().toString(36).slice(2, 6)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const playedUrls: string[] = []
    const prevAudio = globalThis.Audio
    class FakeVoicePackAudio {
      src: string
      volume = 1
      currentTime = 0
      constructor(url: string) { this.src = url }
      play() { playedUrls.push(this.src); return Promise.resolve() }
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
    }
    Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: FakeVoicePackAudio })

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const events: PetDesktopEvent[] = []
      carrier.subscribe((event) => { events.push(event) })
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

      await carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'rich-pack',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机呼吸休闲', 'idle'),
          makeWebPetAsset('睡觉-开始', 'action'),
          makeWebPetAsset('睡觉-循环', 'action'),
          makeWebPetAsset('睡觉-起来', 'action'),
          makeWebPetAsset('吃饭·碗饭', 'action'),
          makeWebPetAsset('吃西瓜', 'action'),
          makeWebPetAsset('吃Token', 'action'),
          makeWebPetAsset('点击回应-开心跃动', 'action'),
          makeWebPetAsset('点击回应-害羞惊讶', 'action'),
          makeWebPetAsset('点击回应-挠痒咯咯笑', 'action'),
          makeWebPetAsset('点击回应-傲娇生气', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
            { name: '睡觉-开始', role: 'action', pool: 'sleep', sleepPhase: 'start' },
            { name: '睡觉-循环', role: 'action', pool: 'sleep', sleepPhase: 'loop' },
            { name: '睡觉-起来', role: 'action', pool: 'sleep', sleepPhase: 'end' },
            { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
            { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
            { name: '吃Token', role: 'action', pool: 'category', category: '吃什么' },
            { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
            { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
            { name: '点击回应-挠痒咯咯笑', role: 'action', pool: 'click' },
            { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
          ],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'rich-pack', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      const feedBtn = root.querySelector<HTMLButtonElement>('[data-pet-feed]')!
      const feedTray = root.querySelector<HTMLElement>('[data-pet-feed-tray]')!
      const sleepBtn = root.querySelector<HTMLButtonElement>('[data-pet-sleep]')!

      // 1. Clicking pet plays original dsh-pet click-duck.wav sound, triggers Q-弹 squash, and shows playful copy.
      stage.setPointerCapture = vi.fn()
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 50, clientY: 50 }))
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, clientX: 50, clientY: 50 }))
      expect(playedUrls.some(url => url.includes('click-duck.wav'))).toBe(true)
      expect(playedUrls.some(url => url.endsWith('.mp3'))).toBe(false)
      expect(root.dataset.petSquash).toBeDefined()
      expect(bubble.dataset.visible).toBe('true')
      expect(bubble.textContent?.length).toBeGreaterThan(2)

      // 2. Hovering then immediately mouse-clicking 喂食 keeps 3-treat tray open; picking 冰西瓜
      // shows watermelon line without static voice MP3 chatter, emits feeding event, and chains follow-up clip cleanly.
      const beforeFeedCount = playedUrls.length
      feedBtn.dispatchEvent(new MouseEvent('pointerenter'))
      expect(feedTray.hidden).toBe(false)
      feedBtn.click()
      expect(feedTray.hidden).toBe(false)
      const drinkBtn = feedTray.querySelector<HTMLButtonElement>('[data-pet-feed-treat="drink"]')!
      drinkBtn.click()
      expect(feedTray.hidden).toBe(true)
      expect(playedUrls.length).toBe(beforeFeedCount)
      expect(bubble.textContent).toContain('冰镇大西瓜')
      expect(events).toContainEqual(expect.objectContaining({ type: 'feeding', treat: 'drink' }))
      const eatingSrc = video.src
      video.onended?.(new Event('ended'))
      expect(video.src).not.toBe(eatingSrc) // chained into joyful follow-up clip

      // 3. Clicking 睡觉 interrupts active host command immediately without static voice MP3 chatter,
      //    plays 睡觉-开始 -> 睡觉-循环, and wake plays 睡觉-起来 -> 待机.
      await carrier.command({
        kind: 'play',
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        name: '点击回应-开心跃动',
        identity: {
          sessionId: 's-1' as never,
          petId: 'avenlo-pet' as never,
          playbackId: 'pb-1' as never,
          commandId: 'cmd-1' as never,
          appearanceRevision: 1,
          rendererGeneration: 1,
        },
      })
      await Promise.resolve()

      const beforeSleepCount = playedUrls.length
      sleepBtn.click()
      await Promise.resolve()
      expect(events.some(
        event => event.type === 'receipt' && event.report.commandId === 'cmd-1' && event.report.status === 'cancelled',
      )).toBe(true)
      expect(events).toContainEqual(expect.objectContaining({ type: 'sleep-state', sleeping: true }))
      expect(sleepBtn.textContent).toBe('唤醒')
      expect(bubble.textContent).toContain('先眯一会儿')
      expect(playedUrls.length).toBe(beforeSleepCount)
      const sleepStartSrc = video.src
      video.onended?.(new Event('ended'))
      expect(video.src).not.toBe(sleepStartSrc) // transitioned seamlessly to 睡觉-循环
      expect(video.loop).toBe(true)

      const beforeWakeCount = playedUrls.length
      sleepBtn.click()
      await Promise.resolve()
      expect(events).toContainEqual(expect.objectContaining({ type: 'sleep-state', sleeping: false }))
      expect(sleepBtn.textContent).toBe('睡觉')
      expect(bubble.textContent).toContain('伸个大懒腰')
      expect(playedUrls.length).toBe(beforeWakeCount)
      const wakeSrc = video.src
      video.onended?.(new Event('ended'))
      expect(video.src).not.toBe(wakeSrc) // transitioned seamlessly back to idle
      expect(video.loop).toBe(true)

      // 4. Setting switches.clickSound = false silences offline MP3 voice pack playback.
      const countBeforeMute = playedUrls.length
      await carrier.command({
        kind: 'behavior',
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        fixed: false,
        frequency: { idle: 68, turn: 5, move: 5, action: 22 },
        physics: {
          gravity: 1400,
          elasticity: 0.78,
          friction: 2.5,
          force: 1,
          topBounce: true,
          petCollision: true,
          collisionShake: true,
          tiltGravity: true,
          shakeThrow: true,
        },
        switches: { clickSound: false, notifications: true, lockScreen: false, tray: true },
      })
      feedBtn.click()
      feedTray.querySelector<HTMLButtonElement>('[data-pet-feed-treat="meal"]')?.click()
      expect(playedUrls.length).toBe(countBeforeMute)
    } finally {
      Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: prevAudio })
    }
  })

  it('fixes feed tray spacing, WCAG AA light hover rose contrast, and highlights feed button while tray is open', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:feed-style')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      requestId: 'feed-style-pack',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      assets: [
        makeWebPetAsset('待机呼吸休闲', 'idle'),
        makeWebPetAsset('吃饭·碗饭', 'action'),
        makeWebPetAsset('吃西瓜', 'action'),
        makeWebPetAsset('吃Token', 'action'),
      ],
      catalog: {
        actions: [
          { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
          { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
          { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
          { name: '吃Token', role: 'action', pool: 'category', category: '吃什么' },
        ],
        scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'feed-style-pack', appearanceRevision: 1 })

    const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
    expect(styleSheet).toContain('padding-bottom: 24px;')
    const feedTrayRule = styleSheet.match(/\.avenlo-web-pet-feed-tray\s*\{[^}]*\}/u)?.[0] ?? ''
    expect(feedTrayRule).toContain('left: auto;')
    expect(feedTrayRule).toContain('right: 0;')
    expect(feedTrayRule).toContain('bottom: calc(100% + 8px);')
    expect(feedTrayRule).toContain('transform: none;')
    expect(feedTrayRule).toContain('max-width: min(228px, calc(100vw - 24px));')
    expect(feedTrayRule).toContain('gap: 2px;')
    expect(feedTrayRule).toContain('padding: 3px 4px;')
    expect(styleSheet).toMatch(/\.avenlo-web-pet-feed-tray::before\s*\{[^}]*bottom:\s*-10px;[^}]*height:\s*12px;/u)
    expect(styleSheet).toMatch(/\.avenlo-web-pet-feed-item\s*\{[^}]*padding:\s*2px\s+7px;[^}]*font-size:\s*11\.5px;/u)
    expect(styleSheet).toContain('var(--dsw-alias-brand-primary')
    expect(styleSheet).not.toContain('rgb(126, 8, 56)')
    expect(styleSheet).not.toContain('#fce3ee')
    expect(styleSheet).not.toContain('rgb(154, 14, 70)')
    const activeBtnPattern = new RegExp(
      [
        '\\.avenlo-web-pet-btn-active,\\s*',
        '\\.avenlo-web-pet-btn\\[data-active="true"\\],\\s*',
        '\\.avenlo-web-pet-btn\\.avenlo-web-pet-bubble-confirm\\.avenlo-web-pet-btn-active\\s*\\{[^}]*\\}',
      ].join(''),
      'u',
    )
    const activeBtnRule = styleSheet.match(activeBtnPattern)?.[0] ?? ''
    expect(activeBtnRule).toContain('var(--dsw-alias-brand-primary')
    expect(activeBtnRule).toContain('font-weight: 600;')
    expect(styleSheet).toMatch(
      /\.avenlo-web-pet-btn:hover:not\(:disabled\)\s*\{[^}]*var\(--dsw-alias-brand-primary/u,
    )
    expect(styleSheet).toMatch(
      /\.avenlo-web-pet-feed-item:hover\s*\{[^}]*var\(--dsw-alias-brand-primary/u,
    )
    expect(styleSheet).toContain('.avenlo-web-pet-speech-wave-bar')
    expect(styleSheet).toContain('.avenlo-web-pet-bubble[data-placement="side-left"]')
    expect(styleSheet).toContain('avenlo-web-pet-alpha-clean-dark')
    expect(styleSheet).not.toContain('#cc1862')
    expect(styleSheet).not.toContain('rgb(204, 24, 98)')
    expect(styleSheet).toContain('.avenlo-web-pet-btn[data-active="true"]')
    expect(styleSheet).toContain('.avenlo-web-pet-dock::before')
    const darkVideoPattern = new RegExp(
      String.raw`\.avenlo-web-pet-root\[data-pet-theme="dark"\]\s+\.avenlo-web-pet-hold,\s*`
      + String.raw`\.avenlo-web-pet-root\[data-pet-theme="dark"\]\s+\.avenlo-web-pet-video\s*\{[^}]*\}`,
      'u',
    )
    const darkVideoRule = styleSheet.match(darkVideoPattern)?.[0] ?? ''
    expect(darkVideoRule).toContain(
      'filter: url(#avenlo-web-pet-alpha-clean-dark) drop-shadow(0 6px 14px rgba(0, 0, 0, 0.42));',
    )
    const darkSpeakingRule = styleSheet.match(
      /\.avenlo-web-pet-root\[data-pet-theme="dark"\]\s+\.avenlo-web-pet-video\[data-speaking="true"\]\s*\{[^}]*\}/u,
    )?.[0] ?? ''
    expect(darkSpeakingRule).toContain('url(#avenlo-web-pet-alpha-clean-dark) drop-shadow(0 6px 14px rgba(0, 0, 0, 0.42))')
    expect(darkSpeakingRule).toContain('brightness(calc(1 + .12 * var(--pet-output-level, 0)))')

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const feedBtn = root.querySelector<HTMLButtonElement>('[data-pet-feed]')!
    const feedTray = root.querySelector<HTMLElement>('[data-pet-feed-tray]')!

    expect(feedTray.hidden).toBe(true)
    expect(feedBtn.dataset.active).toBeUndefined()

    feedBtn.dispatchEvent(new MouseEvent('pointerenter'))
    expect(feedTray.hidden).toBe(false)
    expect(feedBtn.dataset.active).toBe('true')
    expect(feedBtn.getAttribute('aria-expanded')).toBe('true')
    expect(feedTray.querySelector<HTMLButtonElement>('[data-pet-feed-treat="token"]')?.textContent).toBe('能量小零食')

    feedTray.querySelector<HTMLButtonElement>('[data-pet-feed-treat="drink"]')?.click()
    expect(feedTray.hidden).toBe(true)
    expect(feedBtn.dataset.active).toBeUndefined()
    expect(feedBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('escalates 6 rapid clicks to L3 tail-slap screen shatter, enters L4 sulking, coaxes via watermelon or head-pat, tracks cursor gaze, and cleans up FX on dispose', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T12:00:00Z') })
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => `blob:fx-${String((blob as Blob).size)}-${Math.random().toString(36).slice(2, 6)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const removeListenerSpy = vi.spyOn(window, 'removeEventListener')

    let oscStarts = 0
    const oscStartFreqs: number[] = []
    let audioCtxClosed = false
    const audioCtxResume = vi.fn(() => Promise.resolve())
    const prevAudioContext = globalThis.AudioContext
    class ShatterFakeAudioContext {
      state: AudioContextState = 'suspended'
      currentTime = 0
      sampleRate = 44_100
      destination = {} as AudioDestinationNode
      resume() {
        this.state = 'running'
        return audioCtxResume()
      }
      close() {
        audioCtxClosed = true
        this.state = 'closed'
        return Promise.resolve()
      }
      createGain() {
        const gainParam = { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }
        return { gain: gainParam, connect: vi.fn() }
      }
      createOscillator() {
        let initialHz = 0
        return {
          type: 'sine',
          frequency: {
            setValueAtTime: (hz: number) => { initialHz = hz },
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          start: () => {
            oscStarts += 1
            oscStartFreqs.push(initialHz)
          },
          stop: vi.fn(),
        }
      }
      createBuffer(_ch: number, len: number) {
        return { getChannelData: () => new Float32Array(len) }
      }
      createBufferSource() {
        return { buffer: null, connect: vi.fn(), start: vi.fn(), stop: vi.fn() }
      }
      createBiquadFilter() {
        return { type: 'bandpass', frequency: { setValueAtTime: vi.fn() }, Q: { setValueAtTime: vi.fn() }, connect: vi.fn() }
      }
    }
    const prevAudio = globalThis.Audio
    const shatterPlayedAudio: string[] = []
    class ShatterFakeAudio {
      src: string
      volume = 1
      currentTime = 0
      constructor(url: string) { this.src = url }
      play() {
        shatterPlayedAudio.push(this.src)
        return Promise.resolve()
      }
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
    }
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: ShatterFakeAudioContext })
    Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: ShatterFakeAudio })

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

      const presentPromise = carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'shatter-pack',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机呼吸休闲', 'idle'),
          makeWebPetAsset('用鲸鱼尾巴拍打屏幕', 'action'),
          makeWebPetAsset('原地敲击桌面互动', 'action'),
          makeWebPetAsset('点击回应-傲娇生气', 'action'),
          makeWebPetAsset('点击回应-开心跃动', 'action'),
          makeWebPetAsset('点击回应-害羞惊讶', 'action'),
          makeWebPetAsset('吃饭·碗饭', 'action'),
          makeWebPetAsset('吃西瓜', 'action'),
          makeWebPetAsset('吃Token', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
            { name: '用鲸鱼尾巴拍打屏幕', role: 'action', pool: 'category', category: '互动' },
            { name: '原地敲击桌面互动', role: 'action', pool: 'category', category: '互动' },
            { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
            { name: '点击回应-开心跃动', role: 'action', pool: 'click' },
            { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
            { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
            { name: '吃西瓜', role: 'action', pool: 'category', category: '吃什么' },
            { name: '吃Token', role: 'action', pool: 'category', category: '吃什么' },
          ],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      await presentPromise
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'shatter-pack', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      const feedBtn = root.querySelector<HTMLButtonElement>('[data-pet-feed]')!
      const feedTray = root.querySelector<HTMLElement>('[data-pet-feed-tray]')!
      const fxLayer = document.querySelector<HTMLElement>('[data-avenlo-pet-fx="true"]')!

      expect(fxLayer).not.toBeNull()
      stage.setPointerCapture = vi.fn()
      stage.getBoundingClientRect = () => ({
        x: 900, y: 500, left: 900, right: 1100, top: 500, bottom: 700, width: 200, height: 200, toJSON: () => ({}),
      })
      hitbox.getBoundingClientRect = () => ({
        x: 940, y: 520, left: 940, right: 1060, top: 520, bottom: 680, width: 120, height: 160, toJSON: () => ({}),
      })

      // Cursor-follow gaze updates stage CSS custom properties on window pointermove
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: 600, clientY: 500 }))
      vi.advanceTimersByTime(32)
      expect(stage.style.getPropertyValue('--pet-gaze-x')).not.toBe('')
      expect(stage.style.getPropertyValue('--pet-gaze-rot')).not.toBe('')

      const clickBody = (pointerId: number) => {
        stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId, clientX: 1000, clientY: 590 }))
        stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId, clientX: 1000, clientY: 590 }))
      }

      // Clicks 1-3: original dsh-pet click-duck.wav (singleton, 100ms throttled, zero static MP3 chatter) + AudioContext gesture unlock
      clickBody(1)
      expect(audioCtxResume).toHaveBeenCalled()
      expect(shatterPlayedAudio).toHaveLength(1)
      expect(shatterPlayedAudio[0]).toContain('click-duck.wav')
      vi.advanceTimersByTime(1250)
      clickBody(2)
      expect(shatterPlayedAudio).toHaveLength(2)
      expect(shatterPlayedAudio[1]).toContain('click-duck.wav')
      vi.advanceTimersByTime(220)
      clickBody(3)
      vi.advanceTimersByTime(220)

      // Click 4 (L1 warn)
      clickBody(4)
      expect(root.dataset.affectPhase).toBe('warn')
      expect(bubble.textContent).toContain('别再戳啦，再戳大肥鱼要晕了啦！')
      vi.advanceTimersByTime(220)

      // Click 5 (L2 protest)
      clickBody(5)
      expect(root.dataset.affectPhase).toBe('protest')
      expect(bubble.textContent).toContain('喂！真的别戳了哦，本鱼要生气甩尾巴了！')
      expect(fxLayer.querySelector('[data-fx-kind="anger"]')).not.toBeNull()
      vi.advanceTimersByTime(220)

      // Click 6 (L3 tail-slap fourth-wall shatter at F064 = 2667ms)
      clickBody(6)
      expect(root.dataset.affectPhase).toBe('tail-slap')
      expect(bubble.textContent).toContain('巨尾拍屏——啪！！')
      expect(fxLayer.dataset.fxActive).toBeUndefined()

      vi.advanceTimersByTime(2667)
      expect(fxLayer.dataset.fxActive).toBe('tail-slap')
      expect(root.classList.contains('avenlo-web-pet-shaking')).toBe(true)
      expect(oscStarts).toBeGreaterThanOrEqual(5) // 1 thud + 4 glass pings

      vi.advanceTimersByTime(270)
      expect(root.classList.contains('avenlo-web-pet-shaking')).toBe(false)

      // Tail-slap clip ends -> L4 sulking with reversed facing
      video.onended?.(new Event('ended'))
      expect(root.dataset.affectPhase).toBe('sulking')
      expect(video.style.transform).toBe('scaleX(-1)')

      // Clicking body while sulking keeps sulking
      clickBody(7)
      expect(root.dataset.affectPhase).toBe('sulking')
      expect(bubble.textContent).toContain('背过去生闷气了')

      // Coax via watermelon (drink) feed -> restores normal affect, normal facing, soothes cracks, and spawns treat arc + hearts
      feedBtn.click()
      feedTray.querySelector<HTMLButtonElement>('[data-pet-feed-treat="drink"]')?.click()
      expect(root.dataset.affectPhase).toBeUndefined()
      expect(video.style.transform).toBe('')
      expect(bubble.textContent).toContain('看在冰西瓜的份上，原谅你一次好啦！')
      expect(fxLayer.querySelector('[data-fx-treat="drink"]')).not.toBeNull()
      expect(fxLayer.querySelector('[data-fx-kind="heart"]')).not.toBeNull()
      vi.advanceTimersByTime(380)
      expect(fxLayer.dataset.fxActive).toBeUndefined()

      // Dispose cleanly removes FX overlay, pointermove listener, and closes AudioContext
      carrier.dispose()
      activeCarrier = undefined
      expect(document.querySelector('[data-avenlo-pet-fx="true"]')).toBeNull()
      expect(removeListenerSpy).toHaveBeenCalledWith('pointermove', expect.any(Function))
      expect(audioCtxClosed).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: prevAudioContext })
      Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: prevAudio })
    }
  })

  it('triggers fallback 220ms shatter timing without screen-slap clip and coaxes sulking via gentle head-pat', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T12:30:00Z') })
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    const prevMatchMedia = globalThis.matchMedia
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => `blob:fb-${String((blob as Blob).size)}-${Math.random().toString(36).slice(2, 6)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

      const presentPromise = carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'fallback-slap',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机呼吸休闲', 'idle'),
          makeWebPetAsset('用鲸鱼尾巴拍打地面', 'action'),
          makeWebPetAsset('点击回应-害羞惊讶', 'action'),
          makeWebPetAsset('点击回应-傲娇生气', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
            { name: '用鲸鱼尾巴拍打地面', role: 'action', pool: 'category', category: '互动' },
            { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
            { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
          ],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      await presentPromise
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'fallback-slap', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      const fxLayer = document.querySelector<HTMLElement>('[data-avenlo-pet-fx="true"]')!

      stage.setPointerCapture = vi.fn()
      hitbox.getBoundingClientRect = () => ({
        x: 940, y: 520, left: 940, right: 1060, top: 520, bottom: 680, width: 120, height: 160, toJSON: () => ({}),
      })

      for (let i = 1; i <= 6; i += 1) {
        stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: i, clientX: 1000, clientY: 590 }))
        stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: i, clientX: 1000, clientY: 590 }))
        vi.advanceTimersByTime(100)
      }
      expect(root.dataset.affectPhase).toBe('tail-slap')
      // Fallback clip impact triggers at 220ms (already 100ms elapsed after click 6)
      vi.advanceTimersByTime(130)
      expect(fxLayer.dataset.fxActive).toBe('tail-slap')

      video.onended?.(new Event('ended'))
      expect(root.dataset.affectPhase).toBe('sulking')
      expect(video.style.transform).toBe('scaleX(-1)')

      // Head-pat (relY = (540 - 520) / 160 = 0.125 <= 0.34) coaxes pet back to normal
      stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 20, clientX: 1000, clientY: 540 }))
      stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 20, clientX: 1000, clientY: 540 }))
      expect(root.dataset.affectPhase).toBeUndefined()
      expect(video.style.transform).toBe('')
      expect(bubble.textContent).toContain('摸这么温柔就消气啦')
    } finally {
      Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: prevMatchMedia })
    }
  })

  it('places shatter FX layer below pet root, shifts shatter epicenter left, separates landscape bubble, tightens dark alpha anti-fringe, and renders realistic tapered tempered glass', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-03T13:00:00Z') })
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    const prevMatchMedia = globalThis.matchMedia
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => `blob:r2-${String((blob as Blob).size)}-${Math.random().toString(36).slice(2, 6)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const realCreateStageFx = stageFxMod.createWebPetStageFx
    const shatterCalls: Array<{ x: number; y: number }> = []
    vi.spyOn(stageFxMod, 'createWebPetStageFx').mockImplementation(() => {
      const handle = realCreateStageFx()
      return {
        ...handle,
        triggerTailSlapShatter(x: number, y: number) {
          shatterCalls.push({ x, y })
          handle.triggerTailSlapShatter(x, y)
        },
      }
    })

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

      // CSS & dark alpha cutout filter assertions
      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toMatch(new RegExp(`\\.avenlo-web-pet-root\\s*\\{[^}]*z-index:\\s*${WEB_PET_Z_INDEX.root};`, 'u'))
      expect(styleSheet).toMatch(new RegExp(`\\.avenlo-web-pet-fx-layer\\s*\\{[^}]*z-index:\\s*${WEB_PET_Z_INDEX.fxLayer};`, 'u'))
      expect(WEB_PET_Z_INDEX.root).toBeLessThan(70)
      expect(WEB_PET_Z_INDEX.menu).toBeLessThan(70)
      expect(styleSheet).toMatch(/\.avenlo-web-pet-bubble\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100%\s*\+\s*10px\);/u)
      expect(styleSheet).toMatch(
        /\.avenlo-web-pet-root\[data-landscape-stage="true"\]\s+\.avenlo-web-pet-bubble\s*\{\s*bottom:\s*calc\(100%\s*\+\s*10px\);\s*\}/u,
      )
      expect(styleSheet).toMatch(
        /\.avenlo-web-pet-root\[data-landscape-stage="true"\]\s+\.avenlo-web-pet-dock\s*\{\s*margin-top:\s*2px;\s*\}/u,
      )
      expect(styleSheet).not.toContain('margin-bottom: -18px;')
      expect(styleSheet).not.toContain('margin-top: -6px;')
      expect(styleSheet).toContain(
        'body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-root',
      )
      for (const childSel of [
        '.avenlo-web-pet-hitbox',
        '.avenlo-web-pet-bubble',
        '.avenlo-web-pet-dock',
        '.avenlo-web-pet-feed-tray',
        '.avenlo-web-pet-call',
        '.avenlo-web-pet-chat',
      ]) {
        expect(styleSheet).toContain(
          `body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) ${childSel}`,
        )
      }

      const lightFilter = document.getElementById('avenlo-web-pet-alpha-clean')
      expect(lightFilter?.querySelector('feMorphology')).toBeNull()
      const lightFilterFunc = document.querySelector('#avenlo-web-pet-alpha-clean feFuncA')
      expect(lightFilterFunc?.getAttribute('type')).toBe('linear')
      expect(lightFilterFunc?.getAttribute('slope')).toBe('1.03')
      expect(lightFilterFunc?.getAttribute('intercept')).toBe('-0.02')

      const darkFilter = document.getElementById('avenlo-web-pet-alpha-clean-dark')
      expect(darkFilter).not.toBeNull()
      const darkStages = [...(darkFilter?.children ?? [])]
      expect(darkStages.map(el => el.localName)).toEqual([
        'feMorphology',
        'feGaussianBlur',
        'feComponentTransfer',
        'feComposite',
      ])
      const [darkErode, darkBlur, darkTransfer, darkComposite] = darkStages
      expect(darkErode?.getAttribute('in')).toBe('SourceAlpha')
      expect(darkErode?.getAttribute('operator')).toBe('erode')
      expect(darkErode?.getAttribute('radius')).toBe('1.2')
      expect(darkErode?.getAttribute('result')).toBe('erodedAlpha')

      expect(darkBlur?.getAttribute('in')).toBe('erodedAlpha')
      expect(darkBlur?.getAttribute('stdDeviation')).toBe('0.55')
      expect(darkBlur?.getAttribute('result')).toBe('softAlpha')

      expect(darkTransfer?.getAttribute('in')).toBe('softAlpha')
      expect(darkTransfer?.getAttribute('result')).toBe('tightAlpha')
      const darkFilterFunc = darkTransfer?.querySelector('feFuncA')
      expect(darkFilterFunc?.getAttribute('type')).toBe('linear')
      expect(darkFilterFunc?.getAttribute('slope')).toBe('2.2')
      expect(darkFilterFunc?.getAttribute('intercept')).toBe('-0.65')

      expect(darkComposite?.getAttribute('in')).toBe('SourceGraphic')
      expect(darkComposite?.getAttribute('in2')).toBe('tightAlpha')
      expect(darkComposite?.getAttribute('operator')).toBe('in')

      // Shifted epicenter assertion on 6-click tail slap
      const presentPromise = carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'r2-shatter',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机呼吸休闲', 'idle'),
          makeWebPetAsset('用鲸鱼尾巴拍打屏幕', 'action'),
          makeWebPetAsset('点击回应-傲娇生气', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
            { name: '用鲸鱼尾巴拍打屏幕', role: 'action', pool: 'category', category: '互动' },
            { name: '点击回应-傲娇生气', role: 'action', pool: 'click' },
          ],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })
      await vi.advanceTimersByTimeAsync(10)
      await presentPromise
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'r2-shatter', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      stage.setPointerCapture = vi.fn()
      stage.getBoundingClientRect = () => ({
        x: 900, y: 500, left: 900, right: 1100, top: 500, bottom: 700, width: 200, height: 200, toJSON: () => ({}),
      })
      hitbox.getBoundingClientRect = () => ({
        x: 940, y: 520, left: 940, right: 1060, top: 520, bottom: 680, width: 120, height: 160, toJSON: () => ({}),
      })

      for (let i = 1; i <= 6; i += 1) {
        stage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: i, clientX: 1000, clientY: 590 }))
        stage.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: i, clientX: 1000, clientY: 590 }))
        vi.advanceTimersByTime(100)
      }
      vi.advanceTimersByTime(2667)
      expect(shatterCalls).toHaveLength(1)
      expect(shatterCalls[0]?.x).toBeCloseTo(1000 - 200 * 0.44, 5)
      expect(shatterCalls[0]?.y).toBeCloseTo(600 - 200 * 0.06, 5)

      // Tempered glass shatter geometry, tapered 0px crack wedges, facets, jagged crater, and 24 splinters
      const web = stageFxMod.buildShatterWebState(912, 588, 1440, 900, 0)
      expect(web.maxRadius).toBeGreaterThanOrEqual(138)
      expect(web.maxRadius).toBeLessThanOrEqual(212)
      expect(web.rays.length).toBeGreaterThanOrEqual(11)
      expect(web.rays.length).toBeLessThanOrEqual(13)
      expect(web.forks.length).toBeGreaterThan(0)
      expect(web.microChords.length).toBeGreaterThanOrEqual(5)
      expect(web.microChords.length).toBeLessThanOrEqual(7)
      expect(web.facets.length).toBeGreaterThanOrEqual(5)
      expect(web.facets.length).toBeLessThanOrEqual(6)
      expect(web.craterCore.length).toBeGreaterThanOrEqual(8)
      expect(web.shards).toHaveLength(24)

      for (const ray of web.rays) {
        const tip = ray[ray.length - 1]!
        const len = Math.hypot(tip.x - web.cx, tip.y - web.cy)
        expect(len).toBeGreaterThanOrEqual(web.maxRadius * 0.51)
        expect(len).toBeLessThanOrEqual(web.maxRadius * 1.01)
      }
      for (const chord of web.microChords) {
        for (const pt of chord) {
          const dist = Math.hypot(pt.x - web.cx, pt.y - web.cy)
          expect(dist).toBeLessThanOrEqual(web.maxRadius * 0.37)
        }
      }
      for (const facet of web.facets) {
        expect([3, 4]).toContain(facet.verts.length)
      }

      // Tapered crack wedge closes to a literal 0px needle point via fill() without stroke()
      const wedgeMoves: Array<{ op: 'moveTo' | 'lineTo'; x: number; y: number }> = []
      const wedgeFill = vi.fn()
      const wedgeStroke = vi.fn()
      const wedgeCtx: Parameters<typeof stageFxMod.drawTaperedCrackWedge>[0] & { stroke: ReturnType<typeof vi.fn> } = {
        beginPath: vi.fn(),
        moveTo: (x: number, y: number) => { wedgeMoves.push({ op: 'moveTo', x, y }) },
        lineTo: (x: number, y: number) => { wedgeMoves.push({ op: 'lineTo', x, y }) },
        closePath: vi.fn(),
        fill: wedgeFill,
        stroke: wedgeStroke,
      }

      stageFxMod.drawTaperedCrackWedge(
        wedgeCtx,
        [{ x: 100, y: 100 }, { x: 150, y: 100 }, { x: 200, y: 100 }],
        100,
        100,
        200,
        2.4,
        'to-tip',
      )
      expect(wedgeFill).toHaveBeenCalledTimes(1)
      expect(wedgeStroke).not.toHaveBeenCalled()
      // Exact outer tip (200, 100) appears once as a literal 0px needle point between upper and lower edges
      const tipHits = wedgeMoves.filter(pt => Math.abs(pt.x - 200) < 1e-6 && Math.abs(pt.y - 100) < 1e-6)
      expect(tipHits).toHaveLength(1)
      expect(Math.abs(wedgeMoves[0]!.y - wedgeMoves[wedgeMoves.length - 1]!.y)).toBeCloseTo(2.4, 5)

      // Full canvas render after flash (elapsed=400ms): facets/crater gradients, 3 crack passes, zero arcs, rimmed splinters
      const fills: string[] = []
      const strokes: string[] = []
      const gradientStops: string[] = []
      const translates: Array<{ x: number; y: number }> = []
      const arcSpy = vi.fn()
      let curFill: string | CanvasGradient | CanvasPattern = ''
      let curStroke: string | CanvasGradient | CanvasPattern = ''
      const renderCtx: Parameters<typeof stageFxMod.renderShatterWeb>[0] = {
        get fillStyle() { return curFill },
        set fillStyle(val: string | CanvasGradient | CanvasPattern) { curFill = val },
        get strokeStyle() { return curStroke },
        set strokeStyle(val: string | CanvasGradient | CanvasPattern) { curStroke = val },
        lineWidth: 1,
        lineJoin: 'miter',
        save: vi.fn(),
        restore: vi.fn(),
        translate: (x: number, y: number) => { translates.push({ x, y }) },
        rotate: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        closePath: vi.fn(),
        arc: arcSpy,
        fill: () => { if (typeof curFill === 'string') fills.push(curFill) },
        stroke: () => { if (typeof curStroke === 'string') strokes.push(curStroke) },
        createLinearGradient: () => ({
          addColorStop: (_offset: number, color: string) => { gradientStops.push(color) },
        }),
        createRadialGradient: () => ({
          addColorStop: (_offset: number, color: string) => { gradientStops.push(color) },
        }),
      }

      stageFxMod.renderShatterWeb(renderCtx, web, 400, 1)
      expect(arcSpy).not.toHaveBeenCalled()
      expect(fills).toContain('rgba(31, 31, 35, 0.380)')
      expect(fills).toContain('rgba(96, 165, 250, 0.450)')
      expect(fills).toContain('rgba(255, 255, 255, 0.920)')
      expect(translates).toContainEqual({ x: 0.7, y: 0.7 })
      expect(translates).toContainEqual({ x: -0.45, y: -0.45 })
      expect(gradientStops.some(stop => stop.startsWith('rgba(88, 88, 94, 0.130)'))).toBe(true)
      expect(gradientStops.some(stop => stop.startsWith('rgba(255, 255, 255, 0.400)'))).toBe(true)
      expect(strokes.some(stroke => stroke.startsWith('rgba(31, 31, 35, '))).toBe(true)
      expect(fills.some(fill => fill.startsWith('rgba(186, 230, 253, '))).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: prevMatchMedia })
    }
  })

  it('activates drag clip and tilt on move, launches ballistic flight with bounce squash on fast flick, and scores mid-air catches like dsh-pet', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })
    let nextUrlId = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:phys-${String(++nextUrlId)}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const prevAudio = globalThis.Audio
    const playedClips: string[] = []
    class FakePhysicsAudio {
      src: string
      volume = 1
      currentTime = 0
      constructor(url: string) { this.src = url }
      play() { playedClips.push(this.src); return Promise.resolve() }
      pause = vi.fn()
      removeAttribute = vi.fn()
      load = vi.fn()
    }
    Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: FakePhysicsAudio })

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 0
    let fakeNow = 1_000
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = ++nextRafId
      rafCallbacks.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id)
    })
    const flushOneRaf = (stepMs: number): void => {
      const entry = rafCallbacks.entries().next().value
      if (entry === undefined) throw new Error('expected queued rAF callback')
      rafCallbacks.delete(entry[0])
      fakeNow += stepMs
      entry[1](fakeNow)
    }

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        bounds: { x: 400, y: 360, width: 220, height: 220 },
      })

      await carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'phys-pack',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机呼吸休闲', 'idle'),
          makeWebPetAsset('拖拽挣扎晃悠', 'action'),
          makeWebPetAsset('点击回应-害羞惊讶', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机呼吸休闲', role: 'idle', pool: 'idle' },
            { name: '拖拽挣扎晃悠', role: 'action', pool: 'drag' },
            { name: '点击回应-害羞惊讶', role: 'action', pool: 'click' },
          ],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'phys-pack', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
      stage.setPointerCapture = vi.fn()
      const idleSrc = video.src

      // 1. Fast flick drag leftwards switches to drag clip, applies pendulum rotateZ tilt, and launches flight on pointerup.
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 10, clientX: 600, clientY: 400 }))
      fakeNow += 20
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 10, clientX: 540, clientY: 360 }))
      expect(root.dataset.petMotion).toBe('drag')
      expect(video.src).not.toBe(idleSrc)
      expect(stage.style.transform).toContain('rotateZ(')

      fakeNow += 24
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 10, clientX: 420, clientY: 280 }))
      fakeNow += 10
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 10, clientX: 420, clientY: 280 }))

      expect(root.dataset.petMotion).toBe('flight')
      expect(rafCallbacks.size).toBeGreaterThan(0)

      // 2. Step one physics frame — pet advances leftwards under ballistic velocity and gravity.
      const beforeFlightLeft = Number.parseFloat(root.style.left)
      flushOneRaf(20)
      expect(Number.parseFloat(root.style.left)).toBeLessThan(beforeFlightLeft)

      // 3. Catching the flying pet mid-air spawns dsh-pet catch score popup (+N) and plays original click-duck.wav (no static MP3 voice).
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 11, clientX: 820, clientY: 260 }))
      expect(root.dataset.petMotion).toBe('idle')
      const scorePopup = document.querySelector<HTMLElement>('.avenlo-web-pet-score')
      expect(scorePopup).not.toBeNull()
      expect(scorePopup?.textContent).toContain('+')
      expect(scorePopup?.textContent).toContain('速度')
      expect(playedClips.some(url => url.includes('click-duck.wav'))).toBe(true)
      expect(playedClips.some(url => url.endsWith('.mp3'))).toBe(false)
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 11, clientX: 820, clientY: 260 }))

      // 4. Double-press drag activates slingshot mode and draws elastic band (data-fx-slingshot="true").
      const fxOverlay = document.querySelector<HTMLElement>('[data-avenlo-pet-fx="true"]')!
      fakeNow += 400
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 12, clientX: 500, clientY: 400 }))
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 12, clientX: 500, clientY: 400 }))
      expect(playedClips.every(url => url.includes('click-duck.wav'))).toBe(true)
      fakeNow += 140 // within SLINGSHOT_DOUBLE_MS (300ms)
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 13, clientX: 500, clientY: 400 }))
      fakeNow += 30
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 13, clientX: 400, clientY: 460 }))
      expect(fxOverlay.dataset.fxSlingshot).toBe('true')
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 13, clientX: 400, clientY: 460 }))
      expect(fxOverlay.dataset.fxSlingshot).toBeUndefined()
      expect(root.dataset.petMotion).toBe('flight')
    } finally {
      Object.defineProperty(globalThis, 'Audio', { configurable: true, writable: true, value: prevAudio })
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('docks in the bottom-right safe zone on initial load and never overlaps the left sidebar or plugin nav rail', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const leftNav = document.createElement('nav')
    leftNav.setAttribute('aria-label', 'Plugins')
    leftNav.getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 280, bottom: 800, width: 280, height: 800, toJSON: () => ({}),
    })
    const rightbar = document.createElement('div')
    rightbar.setAttribute('data-rightbar-col', '')
    rightbar.getBoundingClientRect = () => ({
      x: 860, y: 0, left: 860, top: 0, right: 1280, bottom: 800, width: 420, height: 800, toJSON: () => ({}),
    })
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => ({
      x: 320, y: 660, left: 320, top: 660, right: 840, bottom: 780, width: 520, height: 120, toJSON: () => ({}),
    })
    document.body.append(leftNav, rightbar, composer)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      // When rightbar + composer squeeze occurs next to a 280px left sidebar, do NOT jump over the left sidebar!
      expect(root.dataset.anchorX).toBe('right')
      expect(root.dataset.anchorY).toBe('bottom')
      expect(root.dataset.rightbarRelocated).toBeUndefined()
      const rightOffset = Number.parseInt(root.style.right, 10)
      const computedLeft = 1280 - 260 - rightOffset
      expect(computedLeft).toBeGreaterThanOrEqual(280 + 16)
      // Split-pane compact mode shrinks the pet and flips the dock upward,
      // keeping 12px clearance above composer without floating into chat prose.
      expect(root.dataset.splitCompact).toBe('true')
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(800 - 660 + 12)
    } finally {
      leftNav.remove()
      rightbar.remove()
      composer.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('opens the categorized searchable Action Picker from the dock and plays selected named actions directly', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-CN')
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avenlo-pet-action-picker')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()

    const carrier = createBrowserPetCarrier()
    activeCarrier = carrier
    if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
    const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
    await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
    await carrier.present({
      petId: 'avenlo-pet',
      generation: 1,
      ownerToken,
      requestId: 'actions-picker-pack',
      appearanceId: 'dsh-pet-original',
      appearanceVersion: 'c253868-1',
      appearanceRevision: 1,
      assets: [
        makeWebPetAsset('待机', 'idle'),
        makeWebPetAsset('可爱宅舞', 'action'),
        makeWebPetAsset('吃大闸蟹', 'action'),
        makeWebPetAsset('写代码', 'action'),
        makeWebPetAsset('堆雪人', 'action'),
      ],
      catalog: {
        actions: [
          { name: '待机', role: 'idle', pool: 'idle' },
          { name: '可爱宅舞', role: 'action', pool: 'category', category: '玩耍', weight: 20 },
          { name: '吃大闸蟹', role: 'action', pool: 'category', category: '吃什么', weight: 16 },
          { name: '写代码', role: 'action', pool: 'category', category: '小动作', weight: 20 },
          { name: '堆雪人', role: 'action', pool: 'category', category: '时节', weight: 14 },
        ],
        scheduler: { top: { idle: 20, turn: 0, move: 0 }, categories: { 玩耍: 30, 吃什么: 20, 小动作: 20, 时节: 10 } },
      },
    })
    await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'actions-picker-pack', appearanceRevision: 1 })

    const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
    const actionsBtn = root.querySelector<HTMLButtonElement>('[data-pet-actions]')!
    const picker = root.querySelector<HTMLElement>('[data-pet-action-picker]')!
    expect(picker.hidden).toBe(true)

    // Open picker from dock button
    actionsBtn.click()
    expect(picker.hidden).toBe(false)
    expect(actionsBtn.getAttribute('aria-expanded')).toBe('true')
    const tabLabels = [...picker.querySelectorAll<HTMLButtonElement>('[data-pet-action-category]')].map(b => b.textContent)
    expect(tabLabels).toEqual(['全部', '玩耍', '吃什么', '小动作', '时节', '基础动作'])
    expect(picker.querySelectorAll('[data-pet-action-name]').length).toBe(5)

    // Filter by category tab
    picker.querySelector<HTMLButtonElement>('[data-pet-action-category="cat:玩耍"]')!.click()
    expect([...picker.querySelectorAll<HTMLButtonElement>('[data-pet-action-name]')].map(b => b.dataset.petActionName)).toEqual(['可爱宅舞'])

    // Search globally across categories
    const search = picker.querySelector<HTMLInputElement>('[data-pet-action-search]')!
    search.value = '大闸蟹'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    const matched = picker.querySelectorAll<HTMLButtonElement>('[data-pet-action-name]')
    expect(matched.length).toBe(1)
    expect(matched[0]?.dataset.petActionName).toBe('吃大闸蟹')

    // Click action -> plays clip and marks active without closing picker
    matched[0]!.click()
    expect(matched[0]?.dataset.active).toBe('true')
    expect(picker.hidden).toBe(false)

    // Random button plays an action and keeps picker open
    picker.querySelector<HTMLButtonElement>('[data-pet-action-random]')!.click()
    expect(picker.hidden).toBe(false)

    // Escape clears search first, second Escape closes picker
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(search.value).toBe('')
    expect(picker.hidden).toBe(false)
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(picker.hidden).toBe(true)

    // Right-click menu entry opens the picker as well
    const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
    hitbox.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 320 }))
    const menuActions = document.querySelector<HTMLButtonElement>('[data-pet-menu-item="actions"]')
    expect(menuActions).not.toBeNull()
    menuActions!.click()
    expect(picker.hidden).toBe(false)
  })

  it('avoids desktop composer+dock area for both pet body and bubble, clamps 390px without right-edge overflow, restores dragged x on resize, and collapses <768px to expandable badge', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => ({
      x: 320, y: 610, left: 320, top: 610, right: 1120, bottom: 730, width: 800, height: 120, toJSON: () => ({}),
    })
    const composerDock = document.createElement('div')
    composerDock.setAttribute('data-composer-dock', '')
    composerDock.getBoundingClientRect = () => ({
      x: 320, y: 730, left: 320, top: 730, right: 1120, bottom: 774, width: 800, height: 44, toJSON: () => ({}),
    })
    document.body.append(composer, composerDock)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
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
      const expandBadge = root.querySelector<HTMLButtonElement>('[data-pet-expand-badge]')!
      const collapseBtn = root.querySelector<HTMLButtonElement>('[data-pet-collapse-badge]')!

      // Desktop >=768px: expanded by default and clears composer + dock vertically
      expect(root.dataset.narrowCollapsed).toBeUndefined()
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(800 - 610 + 52)

      // Bubble placement expands away from composer even near top edge when below would overlap composer
      const bubbleResolved = resolveBubblePlacement({
        rootRect: { x: 980, y: 80, left: 980, top: 80, right: 1240, bottom: 260, width: 260, height: 180, toJSON: () => ({}) },
        spriteRect: { x: 1030, y: 90, left: 1030, top: 90, right: 1190, bottom: 250, width: 160, height: 160, toJSON: () => ({}) },
        composerRect: { x: 320, y: 270, left: 320, top: 270, right: 1160, bottom: 420, width: 840, height: 150, toJSON: () => ({}) },
        bubbleWidth: 240,
        bubbleHeight: 96,
        viewportWidth: 1280,
        viewportHeight: 800,
      })
      expect(bubbleResolved.placement).toBe('side-left')

      // Drag to right side on desktop (x ~ 960), shrink to 390px, verify clamped inside 390px and collapsed
      stage.setPointerCapture = vi.fn()
      stage.getBoundingClientRect = () => ({
        x: 960, y: 200, left: 960, top: 200, right: 1120, bottom: 360, width: 160, height: 160, toJSON: () => ({}),
      })
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 1020, clientY: 260 }))
      stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 980, clientY: 260 }))
      stage.dispatchEvent(new MouseEvent('pointerup', { clientX: 980, clientY: 260 }))
      const desktopLeft = Number.parseInt(root.style.left, 10)
      expect(desktopLeft).toBeGreaterThan(800)

      window.innerWidth = 390
      window.innerHeight = 760
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.narrowCollapsed).toBe('true')
      expect(expandBadge.getAttribute('aria-expanded')).toBe('false')
      const narrowLeft = Number.parseInt(root.style.left, 10)
      expect(narrowLeft).toBeGreaterThanOrEqual(12)
      expect(narrowLeft).toBeLessThanOrEqual(390 - 76 - 12)
      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toContain('position: absolute;')
      expect(styleSheet).toContain('[data-narrow-collapsed="true"]')

      // Click expand badge -> expands; click collapse button -> re-collapses
      expandBadge.click()
      expect(root.dataset.narrowCollapsed).toBe('false')
      expect(expandBadge.getAttribute('aria-expanded')).toBe('true')
      collapseBtn.click()
      expect(root.dataset.narrowCollapsed).toBe('true')

      // Resize back to 1280px -> auto-expands and restores desktop dragged x (not stranded on left!)
      window.innerWidth = 1280
      window.innerHeight = 800
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.narrowCollapsed).toBeUndefined()
      expect(Number.parseInt(root.style.left, 10)).toBe(desktopLeft)
    } finally {
      composer.remove()
      composerDock.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('collapses bubble when expanded rect would cover composer, clamps 390px badge above composer, re-runs resize on 390->1440, and collapses on wide Token Usage pages', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 760 })

    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => mkRect(12, 560, 366, 170)
    document.body.appendChild(composer)

    try {
      const blocked = resolveBubblePlacement({
        rootRect: mkRect(290, 440, 76, 40),
        spriteRect: mkRect(290, 440, 76, 40),
        composerRect: mkRect(12, 360, 366, 200),
        bubbleRect: mkRect(120, 260, 240, 170),
        bubbleWidth: 180,
        bubbleHeight: 80,
        viewportWidth: 390,
        viewportHeight: 620,
      })
      expect(blocked.collapsed).toBe(true)

      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      expect(root.dataset.narrowCollapsed).toBe('true')
      expect(Number.parseInt(root.style.bottom, 10)).toBeGreaterThanOrEqual(760 - 560 + 12)

      // Dragged badge inside composer region on 390px is clamped safely above composer
      let fakeNow = 1000
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
      stage.setPointerCapture = vi.fn()
      stage.getBoundingClientRect = () => mkRect(280, 490, 40, 40)
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 300, clientY: 510 }))
      fakeNow = 1400
      stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 300, clientY: 620 }))
      fakeNow = 1900
      stage.dispatchEvent(new MouseEvent('pointerup', { clientX: 300, clientY: 620 }))
      expect(Number.parseInt(root.style.top, 10) + 40).toBeLessThanOrEqual(560 - 12)

      // Resize 390px -> 1440px re-runs avoidance & expands badge
      window.innerWidth = 1440
      window.innerHeight = 900
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.narrowCollapsed).toBeUndefined()
      expect(Number.parseInt(root.style.left, 10)).toBeLessThanOrEqual(1440 - 260 - 12)

      // Token Usage wide content page sets widePanelCollapsed and stylesheet hides carrier
      const usagePage = document.createElement('div')
      usagePage.setAttribute('data-avenlo-token-usage-page', '')
      document.body.appendChild(usagePage)
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.widePanelCollapsed).toBe('true')
      const styleSheet = document.getElementById('avenlo-web-pet-styles')?.textContent ?? ''
      expect(styleSheet).toContain('data-avenlo-token-usage-page')
      expect(styleSheet).toContain('data-global-panel')
      expect(styleSheet).toContain('data-composer-blocked="true"')
      usagePage.remove()
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.widePanelCollapsed).toBeUndefined()
    } finally {
      composer.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('keeps undragged pet clear of Hero headline and composer on 1000x800 and 1440x900 viewports', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const overlaps = (
      a: { left: number; top: number; right: number; bottom: number },
      b: DOMRect,
    ): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

    const hero = document.createElement('div')
    hero.setAttribute('data-content-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = '一起想，一起做'
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    hero.append(headline, composer)
    document.body.appendChild(hero)

    const measureStageBox = (root: HTMLElement, vw: number, vh: number) => {
      const size = Number.parseInt(root.style.getPropertyValue('--avenlo-pet-size'), 10) || 108
      const right = Number.parseInt(root.style.right, 10)
      const bottom = Number.parseInt(root.style.bottom, 10)
      return { left: vw - right - size, right: vw - right, top: vh - bottom - size, bottom: vh - bottom }
    }

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })

      // 1000x800 standard Hero: right-anchored pet clears both centered composer and headline.
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1000 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })
      let headlineRect = mkRect(360, 320, 280, 48)
      let composerRect = mkRect(180, 400, 680, 150)
      headline.getBoundingClientRect = () => headlineRect
      composer.getBoundingClientRect = () => composerRect

      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })
      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      expect(root.dataset.heroSafe).toBe('true')
      let box = measureStageBox(root, 1000, 800)
      expect(overlaps(box, composerRect)).toBe(false)
      expect(overlaps(box, headlineRect)).toBe(false)

      // 1000x800 tall Hero composer with wide headline where kicking above composer would hit headline.
      headlineRect = mkRect(260, 430, 680, 56)
      composerRect = mkRect(220, 510, 740, 220)
      window.dispatchEvent(new Event('resize'))
      box = measureStageBox(root, 1000, 800)
      expect(overlaps(box, composerRect)).toBe(false)
      expect(overlaps(box, headlineRect)).toBe(false)

      // 1280x800 Hero: stays clear of centered headline and composer.
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })
      headlineRect = mkRect(500, 320, 280, 48)
      composerRect = mkRect(280, 400, 720, 150)
      window.dispatchEvent(new Event('resize'))
      box = measureStageBox(root, 1280, 800)
      expect(overlaps(box, composerRect)).toBe(false)
      expect(overlaps(box, headlineRect)).toBe(false)
      expect(root.style.bottom).toBe('44px')

      // 1440x900 Hero: stays safely in bottom-right corner clear of headline and composer.
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })
      headlineRect = mkRect(560, 340, 320, 50)
      composerRect = mkRect(340, 430, 760, 160)
      window.dispatchEvent(new Event('resize'))
      box = measureStageBox(root, 1440, 900)
      expect(overlaps(box, composerRect)).toBe(false)
      expect(overlaps(box, headlineRect)).toBe(false)
      expect(root.style.bottom).toBe('44px')
    } finally {
      hero.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('keeps Hero below-composer bubbles aligned within composerRect.left across side-left, side-right, below, and centered placements', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const heroRect = mkRect(620, 240, 280, 48)
    const composerRect = mkRect(460, 340, 680, 160) // bottom = 500

    // 1. Pet sits below Hero composer past viewport midline: natural side-left protrudes left of composerRect.left (460),
    //    while side-right fits cleanly inside the viewport -> flip to side-right.
    const flippedRight = resolveBubblePlacement({
      rootRect: mkRect(560, 560, 200, 180),
      spriteRect: mkRect(590, 570, 140, 160),
      composerRect,
      heroRect,
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(flippedRight.placement).toBe('side-right')
    expect(560 + (flippedRight.sideLeftPx ?? 0)).toBeGreaterThanOrEqual(composerRect.left)

    // 2. Pet sits near bottom-right below Hero composer (side-right and below both overflow viewport):
    //    side-left clamps sideRightPx so bubble left edge stays flush at >= composerRect.left (420).
    const tighterComposer = mkRect(420, 380, 540, 160) // bottom = 540
    const clampedSideLeft = resolveBubblePlacement({
      rootRect: mkRect(660, 600, 200, 156),
      spriteRect: mkRect(680, 610, 160, 136),
      composerRect: tighterComposer,
      heroRect: mkRect(540, 300, 280, 48),
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1000,
      viewportHeight: 800,
    })
    expect(clampedSideLeft.placement).toBe('side-left')
    expect(clampedSideLeft.sideRightPx).toBe(160)
    expect(860 - (clampedSideLeft.sideRightPx ?? 0) - 280).toBe(tighterComposer.left)

    // 3. When side-left would protrude left and side-right overflows right, prefer below if below fits cleanly >= composerRect.left.
    const placedBelow = resolveBubblePlacement({
      rootRect: mkRect(680, 500, 200, 180),
      spriteRect: mkRect(700, 510, 160, 160),
      composerRect: mkRect(420, 300, 540, 180),
      heroRect: mkRect(560, 220, 260, 48),
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1000,
      viewportHeight: 800,
    })
    expect(placedBelow.placement).toBe('below')

    // 4. Centered above bubble below Hero composer would protrude left of composerRect.left -> align left to rootRect.left.
    const alignedAbove = resolveBubblePlacement({
      rootRect: mkRect(470, 630, 160, 130),
      spriteRect: mkRect(490, 640, 120, 110),
      composerRect,
      heroRect,
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(alignedAbove.placement).toBeUndefined()
    expect(alignedAbove.align).toBe('left')

    // 5. Real DOM Hero detection: bubbleCtrl.syncPlacement() picks up getHeroHeadlineRect() without explicit heroRect param.
    const hero = document.createElement('div')
    hero.setAttribute('data-content-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = '一起想，一起做'
    headline.getBoundingClientRect = () => mkRect(540, 300, 280, 48)
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    composer.getBoundingClientRect = () => tighterComposer
    hero.append(headline, composer)
    document.body.appendChild(hero)
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1000 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })
    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({ petId: 'avenlo-pet', generation: 1, visible: true, ownerToken })
      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      root.getBoundingClientRect = () => mkRect(660, 600, 200, 156)
      hitbox.getBoundingClientRect = () => mkRect(680, 610, 160, 136)
      bubble.getBoundingClientRect = () => mkRect(386, 612, 280, 96)
      await carrier.notice({ petId: 'avenlo-pet', generation: 1, text: '正在朗读这段内容～', ownerToken })
      expect(bubble.dataset.placement).toBe('side-left')
      expect(bubble.style.getPropertyValue('--avenlo-bubble-side-right')).toBe('160px')
    } finally {
      hero.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('uses 40px collapsed badge height on 700px narrow viewports (641-767px) for anchor avoidance and drag clamping', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 700 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 760 })

    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    // Composer bottom at 660 leaves 100px below: fits 40px badge cleanly (100 - 40 - 12 = 48 >= 16),
    // whereas full 108px stage height would not fit below and would kick far above the composer.
    composer.getBoundingClientRect = () => mkRect(40, 520, 620, 140)
    document.body.appendChild(composer)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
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
      expect(root.dataset.narrowCollapsed).toBe('true')
      expect(Number.parseInt(root.style.bottom, 10)).toBe(44)

      // Dragged badge into composer at 700px clamps using 40px badge height (520 - 40 - 16 = 464), not 108px stage height (396).
      let fakeNow = 1000
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
      stage.setPointerCapture = vi.fn()
      stage.getBoundingClientRect = () => mkRect(560, 440, 40, 40)
      stage.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 580, clientY: 460 }))
      fakeNow = 1400
      stage.dispatchEvent(new MouseEvent('pointermove', { clientX: 580, clientY: 540 }))
      fakeNow = 1900
      stage.dispatchEvent(new MouseEvent('pointerup', { clientX: 580, clientY: 540 }))
      const clampedTop = Number.parseInt(root.style.top, 10)
      expect(clampedTop + 40).toBeLessThanOrEqual(520 - 16)
      expect(clampedTop).toBe(464)
    } finally {
      composer.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('clampDraggedBounds and drag release keep pets clear of Hero headline and composer across 1000x800, 1280x800, and 1440x900', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const overlapsWith = (
      bounds: { x: number; y: number; width: number; height: number },
      rect: DOMRect,
      footprintW = 260,
    ): boolean => (
      bounds.x < rect.right
      && bounds.x + footprintW > rect.left
      && bounds.y < rect.bottom
      && bounds.y + bounds.height > rect.top
    )

    const cases = [
      {
        name: '1000x800 standard Hero',
        vw: 1000,
        vh: 800,
        hero: mkRect(360, 320, 280, 48),
        composer: mkRect(180, 400, 680, 150),
      },
      {
        name: '1000x800 tall Hero (no room below composer)',
        vw: 1000,
        vh: 800,
        hero: mkRect(260, 430, 680, 56),
        composer: mkRect(220, 510, 740, 220),
      },
      {
        name: '1280x800 Hero',
        vw: 1280,
        vh: 800,
        hero: mkRect(500, 320, 280, 48),
        composer: mkRect(260, 400, 760, 150),
      },
      {
        name: '1440x900 Hero',
        vw: 1440,
        vh: 900,
        hero: mkRect(560, 340, 320, 50),
        composer: mkRect(340, 430, 760, 160),
      },
    ] as const

    const hero = document.createElement('div')
    hero.setAttribute('data-content-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = '一起想，一起做'
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    hero.append(headline, composer)
    document.body.appendChild(hero)

    try {
      for (const scenario of cases) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: scenario.vw })
        Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: scenario.vh })
        const onHeadline = clampDraggedBounds(108, scenario.hero.left + 20, scenario.hero.top, scenario.composer, undefined, scenario.hero)
        expect(overlapsWith(onHeadline, scenario.hero), `${scenario.name} headline drop hits hero`).toBe(false)
        expect(overlapsWith(onHeadline, scenario.composer), `${scenario.name} headline drop hits composer`).toBe(false)

        const onComposer = clampDraggedBounds(
          108,
          scenario.composer.left + 80,
          scenario.composer.top + 20,
          scenario.composer,
          undefined,
          scenario.hero,
        )
        expect(overlapsWith(onComposer, scenario.hero), `${scenario.name} composer drop hits hero`).toBe(false)
        expect(overlapsWith(onComposer, scenario.composer), `${scenario.name} composer drop hits composer`).toBe(false)
      }

      // Wide-screen manual drag release onto Hero headline/composer immediately nudges clear
      // without leaving the pet parked over the composer, and remains clear across resize reflow.
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })
      const headlineRect = mkRect(500, 320, 280, 48)
      const composerRect = mkRect(260, 400, 760, 150)
      headline.getBoundingClientRect = () => headlineRect
      composer.getBoundingClientRect = () => composerRect

      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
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
      let fakeNow = 1000
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
      stage.setPointerCapture = vi.fn()
      root.getBoundingClientRect = () => mkRect(1148, 648, 108, 108)
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 21, clientX: 1180, clientY: 680 }))
      fakeNow = 1400
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 21, clientX: 560, clientY: 340 }))
      fakeNow = 2000
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 21, clientX: 560, clientY: 340 }))

      const dropped = {
        x: Number.parseInt(root.style.left, 10),
        y: Number.parseInt(root.style.top, 10),
        width: 108,
        height: 108,
      }
      expect(overlapsWith(dropped, headlineRect)).toBe(false)
      expect(overlapsWith(dropped, composerRect)).toBe(false)

      window.dispatchEvent(new Event('resize'))
      const settled = {
        x: Number.parseInt(root.style.left, 10),
        y: Number.parseInt(root.style.top, 10),
        width: 108,
        height: 108,
      }
      expect(overlapsWith(settled, headlineRect)).toBe(false)
      expect(overlapsWith(settled, composerRect)).toBe(false)
    } finally {
      hero.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('intercepts autonomous Hero walks that overlap the headline band or sweep through the composer', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:hero-walk-${String(Math.random())}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const hero = document.createElement('div')
    hero.setAttribute('data-content-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = '一起想，一起做'
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    hero.append(headline, composer)
    document.body.appendChild(hero)

    const walkMovement = { minDist: 360, maxDist: 420, leadSec: 0, tailSec: 0, margin: 24 }
    const walkAction = { name: '漫步', role: 'action' as const, pool: 'move' as const, movement: walkMovement }
    const chooseNextSpy = vi.spyOn(schedule, 'chooseNext').mockReturnValue({
      kind: 'move',
      action: walkAction,
      movement: walkMovement,
    })

    try {
      let headlineRect = mkRect(500, 300, 280, 48)
      let composerRect = mkRect(260, 400, 760, 150)
      headline.getBoundingClientRect = () => headlineRect
      composer.getBoundingClientRect = () => composerRect

      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })
      await carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'walk-pack',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机', 'idle'),
          makeWebPetAsset('漫步', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机', role: 'idle', pool: 'idle' },
            walkAction,
          ],
          scheduler: { top: { idle: 0, turn: 0, move: 100 }, categories: {} },
        },
      })
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'walk-pack', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      stage.setPointerCapture = vi.fn()

      // 1. Place pet in the Hero headline horizontal band (far right of headline): walk must be intercepted in place.
      let fakeNow = 1000
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
      root.getBoundingClientRect = () => mkRect(1148, 648, 108, 108)
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 31, clientX: 1180, clientY: 680 }))
      fakeNow = 1400
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 31, clientX: 1000, clientY: 320 }))
      fakeNow = 2000
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 31, clientX: 1000, clientY: 320 }))
      const leftInHeroBand = root.style.left
      chooseNextSpy.mockClear()
      vi.advanceTimersByTime(35_000)
      expect(chooseNextSpy).toHaveBeenCalled()
      expect(root.dataset.petMotion).not.toBe('move')
      expect(root.style.left).toBe(leftInHeroBand)

      // 2. Place pet to the right of composer in the composer's vertical band: leftward walk toward composer must be intercepted.
      composerRect = mkRect(260, 420, 680, 150)
      headlineRect = mkRect(500, 260, 280, 48)
      root.getBoundingClientRect = () => mkRect(1000, 320, 108, 108)
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 32, clientX: 1040, clientY: 350 }))
      fakeNow = 2400
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 32, clientX: 1040, clientY: 460 }))
      fakeNow = 3000
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 32, clientX: 1040, clientY: 460 }))
      const leftBesideComposer = root.style.left
      chooseNextSpy.mockClear()
      vi.advanceTimersByTime(35_000)
      expect(chooseNextSpy).toHaveBeenCalled()
      expect(root.dataset.petMotion).not.toBe('move')
      expect(root.style.left).toBe(leftBesideComposer)

      // 3. Place pet in the open bottom corridor below composer: autonomous walk is permitted and translates horizontally.
      root.getBoundingClientRect = () => mkRect(1000, 460, 108, 108)
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 33, clientX: 1040, clientY: 490 }))
      fakeNow = 3400
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 33, clientX: 1040, clientY: 640 }))
      fakeNow = 4000
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 33, clientX: 1040, clientY: 640 }))
      const leftInOpenCorridor = root.style.left
      chooseNextSpy.mockClear()
      vi.advanceTimersByTime(35_000)
      expect(chooseNextSpy).toHaveBeenCalled()
      expect(root.style.left).not.toBe(leftInOpenCorridor)
      expect(Number.parseInt(root.style.top, 10)).toBeGreaterThanOrEqual(composerRect.bottom + 16)
    } finally {
      hero.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('starts autonomous walk from measured rect without lead-frame jump, preserves tail animation and sidebar re-anchoring, clears splitCompact on free drag, and handles walk-to with deferred resize sync', async () => {
    vi.useFakeTimers()
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:walk-fix-${String(Math.random())}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 0
    let fakeNow = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = ++nextRafId
      rafCallbacks.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id)
    })
    const stepNextRaf = (dtMs: number): void => {
      const entry = rafCallbacks.entries().next().value
      if (entry === undefined) throw new Error('expected queued rAF callback')
      rafCallbacks.delete(entry[0])
      fakeNow += dtMs
      entry[1](fakeNow)
    }

    const walkMovement = { minDist: 260, maxDist: 260, leadSec: 0.6, tailSec: 0.7, margin: 24 }
    const walkAction = { name: '漫步', role: 'action' as const, pool: 'move' as const, movement: walkMovement }
    vi.spyOn(schedule, 'chooseNext').mockReturnValue({
      kind: 'move',
      action: walkAction,
      movement: walkMovement,
    })

    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
      const { ownerToken } = await carrier.claimOwner({ expectedOwner: null })
      await carrier.open({
        petId: 'avenlo-pet',
        generation: 1,
        visible: true,
        ownerToken,
        home: { anchor: 'bottom-right', offsetX: 24, offsetY: 44 },
      })
      await carrier.present({
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        requestId: 'walk-fix-pack',
        appearanceId: 'dsh-pet-original',
        appearanceVersion: 'c253868-1',
        appearanceRevision: 1,
        assets: [
          makeWebPetAsset('待机', 'idle'),
          makeWebPetAsset('漫步', 'action'),
        ],
        catalog: {
          actions: [
            { name: '待机', role: 'idle', pool: 'idle' },
            walkAction,
          ],
          scheduler: { top: { idle: 0, turn: 0, move: 100 }, categories: {} },
        },
      })
      await carrier.activate({ petId: 'avenlo-pet', generation: 1, ownerToken, requestId: 'walk-fix-pack', appearanceRevision: 1 })

      const root = document.querySelector<HTMLElement>('[data-avenlo-web-pet="avenlo-pet"]')!
      const stage = root.querySelector<HTMLElement>('.avenlo-web-pet-stage')!
      const video = root.querySelector<HTMLVideoElement>('.avenlo-web-pet-video')!
      root.getBoundingClientRect = () => mkRect(1120, 612, 120, 108)
      stage.getBoundingClientRect = () => mkRect(1120, 612, 120, 108)

      // Video duration (1.2s) <= leadSec + tailSec (1.3s): guardrail prevents 1ms teleport and keeps tail animation alive.
      let mockCurrentTime = 0
      let mockEnded = false
      Object.defineProperties(video, {
        duration: { configurable: true, get: () => 1.2 },
        readyState: { configurable: true, get: () => 4 },
        paused: { configurable: true, get: () => false },
        ended: { configurable: true, get: () => mockEnded },
        currentTime: { configurable: true, get: () => mockCurrentTime },
      })

      // Trigger autonomous walk via idle loop.
      vi.advanceTimersByTime(33_000)
      expect(root.dataset.petMotion).toBe('move')
      expect(root.dataset.anchorY).toBe('bottom')

      // During lead phase (progress === 0), anchor attributes stay intact (no 0-frame jump).
      mockCurrentTime = 0.1
      stepNextRaf(100)
      expect(root.dataset.anchorY).toBe('bottom')
      expect(root.style.left).toBe('auto')

      // Mid-travel: moves smoothly from measured rect (1120, 612), never teleports in 1 frame.
      mockCurrentTime = 0.55
      stepNextRaf(450)
      expect(root.style.top).toBe('612px')
      const midLeft = Number.parseInt(root.style.left, 10)
      expect(midLeft).toBeLessThan(1120)

      // Resize mid-walk is deferred (does NOT yank back to right-anchored CSS while walking).
      window.dispatchEvent(new Event('resize'))
      expect(root.dataset.petMotion).toBe('move')
      expect(root.style.left).toBe(`${String(midLeft)}px`)

      // Reached target (progress === 1): stays in 'move' for tailSec until video ended (does not chop tail).
      mockCurrentTime = 0.9
      stepNextRaf(350)
      expect(root.dataset.petMotion).toBe('move')

      // Video ends -> finishes walk, flushes deferred resize, and re-anchors because userDragged stayed false!
      mockEnded = true
      video.onended?.(new Event('ended'))
      expect(root.dataset.petMotion).toBe('idle')
      expect(root.style.right).toBe('24px')
      expect(root.style.left).toBe('auto')

      // Clear splitCompact when moving freely via walk-to command.
      root.dataset.splitCompact = 'true'
      mockCurrentTime = 0.6
      mockEnded = false
      await carrier.command({
        kind: 'walk-to',
        petId: 'avenlo-pet',
        generation: 1,
        ownerToken,
        x: 640,
        y: 500,
      })
      expect(root.dataset.petMotion).toBe('move')
      stepNextRaf(16)
      expect(root.dataset.splitCompact).toBeUndefined()
      mockEnded = true
      video.onended?.(new Event('ended'))
      expect(root.dataset.petMotion).toBe('idle')
      expect(Number.parseInt(root.style.left, 10)).toBe(640)
      expect(Number.parseInt(root.style.top, 10)).toBe(500)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })

  it('gently nudges free-drag drops clear of Hero composer without crossing left sidebar or right edge, clears splitCompact, and syncs bubble placement', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    const prevInnerWidth = window.innerWidth
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 })

    const mkRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
    })
    const leftSidebar = document.createElement('div')
    leftSidebar.setAttribute('data-sidebar-col', '')
    leftSidebar.getBoundingClientRect = () => mkRect(0, 0, 260, 900)

    const hero = document.createElement('div')
    hero.setAttribute('data-content-phase', 'hero')
    const headline = document.createElement('h1')
    headline.textContent = '一起想，一起做'
    const headlineRect = mkRect(680, 260, 340, 56)
    headline.getBoundingClientRect = () => headlineRect
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-card', '')
    const composerRect = mkRect(340, 360, 740, 160)
    composer.getBoundingClientRect = () => composerRect
    hero.append(headline, composer)
    document.body.append(leftSidebar, hero)

    try {
      const carrier = createBrowserPetCarrier()
      activeCarrier = carrier
      if (!carrier?.claimOwner) throw new Error('browser carrier unavailable')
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
      const hitbox = root.querySelector<HTMLElement>('.avenlo-web-pet-hitbox')!
      const bubble = root.querySelector<HTMLElement>('.avenlo-web-pet-bubble')!
      await carrier.notice({ petId: 'avenlo-pet', generation: 1, text: '我会躲开输入框哦～', ownerToken })
      expect(bubble.dataset.visible).toBe('true')

      // Drag toward left-center of composer (near left sidebar) with splitCompact set.
      root.dataset.splitCompact = 'true'
      let fakeNow = 1000
      vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
      stage.setPointerCapture = vi.fn()
      const liveRect = () => {
        const left = Number.parseInt(root.style.left, 10)
        const top = Number.parseInt(root.style.top, 10)
        return Number.isFinite(left) && Number.isFinite(top)
          ? mkRect(left, top, 260, 108)
          : mkRect(1148, 648, 260, 108)
      }
      root.getBoundingClientRect = liveRect
      hitbox.getBoundingClientRect = liveRect
      stage.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 41, clientX: 1180, clientY: 680 }))
      fakeNow = 1400
      stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 41, clientX: 412, clientY: 492 }))
      fakeNow = 2000
      stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 41, clientX: 412, clientY: 492 }))

      const left = Number.parseInt(root.style.left, 10)
      const top = Number.parseInt(root.style.top, 10)
      expect(root.dataset.splitCompact).toBeUndefined()
      // Never crosses left sidebar (260 + 16 = 276) or right viewport edge (1440 - 260 - 12 = 1168)
      expect(left).toBeGreaterThanOrEqual(276)
      expect(left + 260).toBeLessThanOrEqual(1440 - 12)
      // Clears both composer and Hero headline
      const hitsComposer = left < composerRect.right && left + 260 > composerRect.left
        && top < composerRect.bottom && top + 108 > composerRect.top
      const hitsHeadline = left < headlineRect.right && left + 260 > headlineRect.left
        && top < headlineRect.bottom && top + 108 > headlineRect.top
      expect(hitsComposer).toBe(false)
      expect(hitsHeadline).toBe(false)
      // Bubble placement synced immediately after settling below composer (side placement avoids composer above)
      expect(bubble.dataset.composerBlocked).toBeUndefined()
      expect(bubble.dataset.placement).toBe('side-right')
    } finally {
      leftSidebar.remove()
      hero.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight })
    }
  })
})
