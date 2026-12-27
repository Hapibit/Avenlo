// @vitest-environment jsdom
import { Context as ClientContext } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, type LiveVoiceControl } from '../src/client/index.tsx'
import { LIVE_HEAR_COMMAND, LIVE_SAY_COMMAND } from '../src/ids.ts'
import { en, zh } from '../src/client/locales.ts'

interface MountedClient {
  readonly control: LiveVoiceControl
  readonly ctx: ClientContext
  readonly registrations: { name: string; key?: string }[]
  dispose(): Promise<void>
}

function mountClient(sessionsById?: Record<string, { id: string; retainedBy: { mainView?: number } }>): MountedClient {
  const ctx = new ClientContext()
  const localeKey: string = 'locale'
  const slotsKey: string = 'slots'
  const sessionsKey: string = 'sessions'
  ctx.provide(localeKey, {
    register: () => () => {},
    bind: () => (key: string) => key,
  })
  const registrations: MountedClient['registrations'] = []
  ctx.provide(slotsKey, {
    inject: (_name: string, applySlot: () => () => void) => applySlot(),
    register: (slot: MountedClient['registrations'][number]) => {
      registrations.push(slot)
      return () => {}
    },
  })
  if (sessionsById !== undefined) {
    ctx.provide(sessionsKey, {
      list: {
        getSnapshot: () => ({ byId: sessionsById }),
      },
    })
  }
  apply(ctx)
  const provided = ctx.get('avenloVoice')
  if (provided === undefined) throw new Error('expected avenloVoice service')
  return {
    control: provided,
    ctx,
    registrations,
    async dispose() {
      await ctx.fiber.dispose()
    },
  }
}

function markActive(control: LiveVoiceControl, sessionId: string) {
  const session = control.sessionOf(sessionId)
  const base = session.snapshot
  vi.spyOn(session, 'snapshot', 'get').mockReturnValue({ ...base, phase: 'listening' })
  const toggle = vi.spyOn(session, 'toggle').mockResolvedValue()
  const stop = vi.spyOn(session, 'stop').mockResolvedValue()
  return { session, toggle, stop }
}

describe('voice client shortcuts and session resolution', () => {
  let mounted: MountedClient | undefined

  beforeEach(() => {
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
  })

  afterEach(async () => {
    await mounted?.dispose()
    mounted = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
  })

  it('requires Shift with Ctrl/Cmd+L so bare Ctrl/Cmd+L never hijacks browser address bar', () => {
    window.history.replaceState(null, '', '/sessions/session-url')
    mounted = mountClient()
    const target = mounted.control.sessionOf('session-url')
    const toggle = vi.spyOn(target, 'toggle').mockResolvedValue()

    const bareCtrl = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, cancelable: true })
    window.dispatchEvent(bareCtrl)
    expect(bareCtrl.defaultPrevented).toBe(false)
    expect(toggle).not.toHaveBeenCalled()

    const bareMeta = new KeyboardEvent('keydown', { key: 'l', metaKey: true, cancelable: true })
    window.dispatchEvent(bareMeta)
    expect(bareMeta.defaultPrevented).toBe(false)
    expect(toggle).not.toHaveBeenCalled()

    const shiftCtrl = new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(shiftCtrl)
    expect(shiftCtrl.defaultPrevented).toBe(true)
    expect(toggle).toHaveBeenCalledTimes(1)

    const shiftMeta = new KeyboardEvent('keydown', { key: 'L', metaKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(shiftMeta)
    expect(shiftMeta.defaultPrevented).toBe(true)
    expect(toggle).toHaveBeenCalledTimes(2)

    expect(en.hint).toContain('Ctrl+Shift+L')
    expect(en.hint).not.toMatch(/(?<!Shift\+)Ctrl\+L/u)
    expect(zh.hint).toContain('Ctrl+Shift+L')
    expect(zh.hint).not.toMatch(/(?<!Shift\+)Ctrl\+L/u)
  })

  it('resolves current session via ctx.sessions mainView -> URL -> [data-session-id] -> active call only, ignoring idle map entries', async () => {
    mounted = mountClient({
      'session-bg': { id: 'session-bg', retainedBy: {} },
      'session-main': { id: 'session-main', retainedBy: { mainView: 1 } },
    })
    window.history.replaceState(null, '', '/sessions/session-url')
    document.body.innerHTML = '<div data-session-id="session-dom"></div>'
    const mainToggle = vi.spyOn(mounted.control.sessionOf('session-main'), 'toggle').mockResolvedValue()
    const urlToggle = vi.spyOn(mounted.control.sessionOf('session-url'), 'toggle').mockResolvedValue()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, cancelable: true }))
    expect(mainToggle).toHaveBeenCalledTimes(1)
    expect(urlToggle).not.toHaveBeenCalled()

    await mounted.dispose()
    // Without mainView retention, falls back to URL, then DOM, and never an arbitrary idle session in owner.
    mounted = mountClient({ 'session-bg': { id: 'session-bg', retainedBy: {} } })
    const idleVisited = mounted.control.sessionOf('session-idle-visited')
    const idleToggle = vi.spyOn(idleVisited, 'toggle').mockResolvedValue()

    window.history.replaceState(null, '', '/')
    document.body.innerHTML = ''
    const noSessionEvent = new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(noSessionEvent)
    expect(noSessionEvent.defaultPrevented).toBe(false)
    expect(idleToggle).not.toHaveBeenCalled()

    // When an active (non-idle) call exists and no other session selector is present, fallback finds the active call.
    const active = markActive(mounted.control, 'session-active')
    const activeFallbackEvent = new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(activeFallbackEvent)
    expect(activeFallbackEvent.defaultPrevented).toBe(true)
    expect(active.toggle).toHaveBeenCalledTimes(1)
  })

  it('guards Escape against defaultPrevented, IME composition, typing targets, and open dialogs', () => {
    window.history.replaceState(null, '', '/sessions/session-1')
    mounted = mountClient()
    const active = markActive(mounted.control, 'session-1')

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    prevented.preventDefault()
    window.dispatchEvent(prevented)
    expect(active.stop).not.toHaveBeenCalled()

    const composing = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, cancelable: true })
    window.dispatchEvent(composing)
    expect(composing.defaultPrevented).toBe(false)
    expect(active.stop).not.toHaveBeenCalled()

    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const spanInEditable = document.createElement('span')
    editable.appendChild(spanInEditable)
    document.body.append(input, textarea, editable)

    for (const element of [input, textarea, spanInEditable]) {
      const escInEditor = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      element.dispatchEvent(escInEditor)
      expect(escInEditor.defaultPrevented).toBe(false)
      expect(active.stop).not.toHaveBeenCalled()
    }

    for (const dialogHtml of [
      '<div role="dialog"></div>',
      '<div aria-modal="true"></div>',
      '<dialog open></dialog>',
      '<div role="menu"></div>',
      '<div role="listbox"></div>',
      '<details open><summary>Help</summary></details>',
    ]) {
      document.body.innerHTML = dialogHtml
      const escWithModal = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      document.body.dispatchEvent(escWithModal)
      expect(escWithModal.defaultPrevented).toBe(false)
      expect(active.stop).not.toHaveBeenCalled()
    }

    document.body.innerHTML = ''
    const cleanEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.body.dispatchEvent(cleanEsc)
    expect(cleanEsc.defaultPrevented).toBe(true)
    expect(active.stop).toHaveBeenCalledTimes(1)
  })

  it('prefers ending the active session call on Escape before falling back when only one call is active', async () => {
    mounted = mountClient({
      'session-two': { id: 'session-two', retainedBy: { mainView: 1 } },
    })
    const one = markActive(mounted.control, 'session-one')
    const two = markActive(mounted.control, 'session-two')

    const escActiveMatch = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    window.dispatchEvent(escActiveMatch)
    expect(escActiveMatch.defaultPrevented).toBe(true)
    expect(two.stop).toHaveBeenCalledTimes(1)
    expect(one.stop).not.toHaveBeenCalled()

    await mounted.dispose()
    // Viewing an idle session while exactly one other session has an active call falls back to that active call.
    mounted = mountClient({
      'session-idle': { id: 'session-idle', retainedBy: { mainView: 1 } },
    })
    mounted.control.sessionOf('session-idle')
    const single = markActive(mounted.control, 'session-background-call')
    const escFallback = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    window.dispatchEvent(escFallback)
    expect(escFallback.defaultPrevented).toBe(true)
    expect(single.stop).toHaveBeenCalledTimes(1)
  })
  it('registers the right mic trigger and both chat projections without a dock slot', () => {
    mounted = mountClient()
    // Avenlo: voice mic button moved to conversation.input.right beside the send button.
    expect(mounted.registrations).toContainEqual(expect.objectContaining({ name: 'settings.section.icon', id: 'avenlo-voice' }))
    expect(mounted.registrations).toContainEqual(expect.objectContaining({ name: 'conversation.input.right' }))
    expect(mounted.registrations.map(item => item.name)).not.toContain('conversation.input.dock')
    for (const command of [LIVE_HEAR_COMMAND, LIVE_SAY_COMMAND]) {
      expect(mounted.registrations).toContainEqual(expect.objectContaining({
        name: 'conversation.chat.commandview',
        key: command,
      }))
    }
  })

  it('tracks the real call phase and only stops the requested session without creating missing sessions', async () => {
    mounted = mountClient()
    const owner = mounted.control
    const createSession = vi.spyOn(owner, 'sessionOf')
    const controls = mounted.ctx.get('composerVoiceControls')
    expect(controls).toBeDefined()
    if (controls === undefined) throw new Error('Composer voice controls missing')

    expect(controls.isActive('missing')).toBe(false)
    await controls.hangUp('missing')
    expect(createSession).not.toHaveBeenCalled()

    vi.stubGlobal('AudioContext', class {
      readonly state = 'running'
      addEventListener(): void {}
      removeEventListener(): void {}
      close(): Promise<void> { return Promise.resolve() }
    })
    let releaseStatus: () => void = () => {}
    const statusReady = new Promise<void>((resolve) => { releaseStatus = resolve })
    const a = owner.sessionOf('call-a')
    const b = owner.sessionOf('call-b')
    vi.spyOn(a, 'refreshStatus').mockReturnValue(statusReady)
    vi.spyOn(b, 'refreshStatus').mockReturnValue(statusReady)
    const stopA = vi.spyOn(a, 'stop')
    const stopB = vi.spyOn(b, 'stop')
    const toggleA = vi.spyOn(a, 'toggle')
    const phaseHistory: boolean[][] = []
    const unsubscribe = controls.subscribe(() => {
      phaseHistory.push([controls.isActive('call-a'), controls.isActive('call-b')])
    })

    const dialA = a.start()
    expect(phaseHistory).toEqual([[true, false]])
    await controls.hangUp('call-b')
    expect(stopA).not.toHaveBeenCalled()
    expect(stopB).not.toHaveBeenCalled()
    await controls.hangUp('call-a')
    expect(stopA).toHaveBeenCalledOnce()
    expect(stopB).not.toHaveBeenCalled()
    expect(toggleA).not.toHaveBeenCalled()
    expect(phaseHistory.at(-1)).toEqual([false, false])
    await controls.hangUp('call-a')
    expect(stopA).toHaveBeenCalledOnce()

    const dialB = b.start()
    expect(phaseHistory.at(-1)).toEqual([false, true])
    unsubscribe()
    await controls.hangUp('call-b')
    expect(stopB).toHaveBeenCalledOnce()
    expect(phaseHistory).toHaveLength(3)
    releaseStatus()
    await Promise.all([dialA, dialB])
  })

  it('does not hijack Space on the hangup trigger to mute, preserving native button activation across controls', () => {
    mounted = mountClient()
    window.history.replaceState(null, '', '/sessions/call-a')
    const active = markActive(mounted.control, 'call-a')
    const mute = vi.spyOn(active.session, 'toggleMute').mockImplementation(() => {})
    document.body.innerHTML = '<div data-live-voice-chip><button data-live-voice-trigger="call-a"></button>'
      + '<button data-live-voice-mute="call-a"></button><button data-action></button></div><textarea></textarea>'
    for (const selector of ['[data-action]', 'textarea', '[data-live-voice-trigger]', '[data-live-voice-mute]']) {
      const target = document.querySelector<HTMLElement>(selector)
      target?.focus()
      const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      target?.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(mute).not.toHaveBeenCalled()
  })

  it('decorates bare /live via commandUi so /live directly toggles realtime voice calls', async () => {
    const decorated: {
      readonly name: string
      available(session: { readonly sessionId: string }): boolean
      readonly ui: { readonly kind: string; run(session: { readonly sessionId: string }): void }
    }[] = []
    let disposedCount = 0
    const ctx = new ClientContext()
    const localeKey: string = 'locale'
    const slotsKey: string = 'slots'
    const commandUiKey: string = 'commandUi'
    ctx.provide(localeKey, {
      register: () => () => {},
      bind: () => (key: string) => key,
    })
    ctx.provide(slotsKey, {
      inject: (_name: string, applySlot: () => () => void) => applySlot(),
      register: () => () => {},
    })
    ctx.provide(commandUiKey, {
      decorate: (spec: (typeof decorated)[number]) => {
        decorated.push(spec)
        return () => { disposedCount += 1 }
      },
    })
    const fiber = ctx.plugin({ name: 'avenlo-voice-client', inject: ['slots', 'locale'], apply })
    await fiber.await()

    const control = ctx.get('avenloVoice')
    if (control === undefined) throw new Error('expected avenloVoice service')
    expect(decorated).toHaveLength(1)
    const liveSpec = decorated[0]
    expect(liveSpec?.name).toBe('live')
    expect(liveSpec?.ui.kind).toBe('action')
    expect(liveSpec?.available({ sessionId: '' })).toBe(false)
    expect(liveSpec?.available({ sessionId: 'session-live-1' })).toBe(true)

    const toggle = vi.spyOn(control.sessionOf('session-live-1'), 'toggle').mockResolvedValue()
    liveSpec?.ui.run({ sessionId: 'session-live-1' })
    expect(toggle).toHaveBeenCalledTimes(1)

    await ctx.fiber.dispose()
    expect(disposedCount).toBe(1)
  })

  it('treats pet-owned calls as active in composerVoiceControls, Escape, and cross-session Ctrl+Shift+L while isolating skydive calls', async () => {
    mounted = mountClient({
      'pet-s': { id: 'pet-s', retainedBy: {} },
      'idle-main': { id: 'idle-main', retainedBy: { mainView: 1 } },
    })
    const controls = mounted.ctx.get('composerVoiceControls')
    expect(controls).toBeDefined()
    if (controls === undefined) throw new Error('Composer voice controls missing')

    const petSession = mounted.control.sessionOf('pet-s')
    Object.defineProperty(petSession, 'callOwner', { value: 'pet', configurable: true })
    const petState = { ...petSession.snapshot, phase: 'listening' as const }
    vi.spyOn(petSession, 'snapshot', 'get').mockReturnValue(petState)
    const petStop = vi.spyOn(petSession, 'stop').mockResolvedValue()
    const petToggle = vi.spyOn(petSession, 'toggle').mockResolvedValue()
    const idleMainToggle = vi.spyOn(mounted.control.sessionOf('idle-main'), 'toggle').mockResolvedValue()
    expect(controls.isActive('pet-s')).toBe(true)
    await controls.hangUp('pet-s')
    expect(petStop).toHaveBeenCalledOnce()

    // Pressing Ctrl+Shift+L while viewing idle-main toggles the active shared pet call instead of starting a second call.
    const hotkey = new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, cancelable: true })
    window.dispatchEvent(hotkey)
    expect(hotkey.defaultPrevented).toBe(true)
    expect(petToggle).toHaveBeenCalledOnce()
    expect(idleMainToggle).not.toHaveBeenCalled()

    const skySession = mounted.control.sessionOf('sky-s')
    Object.defineProperty(skySession, 'callOwner', { value: 'skydive', configurable: true })
    const skyState = { ...skySession.snapshot, phase: 'listening' as const }
    vi.spyOn(skySession, 'snapshot', 'get').mockReturnValue(skyState)
    const skyStop = vi.spyOn(skySession, 'stop').mockResolvedValue()
    expect(controls.isActive('sky-s')).toBe(false)
    await controls.hangUp('sky-s')
    expect(skyStop).not.toHaveBeenCalled()
  })

  it('reports phase=error as inactive with hasError=true, notifies subscribers, and isolates skydive errors', async () => {
    mounted = mountClient()
    const controls = mounted.ctx.get('composerVoiceControls')
    if (controls === undefined) throw new Error('Composer voice controls missing')

    const session = mounted.control.sessionOf('err-s')
    const stopSpy = vi.spyOn(session, 'stop').mockResolvedValue()
    const history: [boolean, boolean][] = []
    const unsubscribe = controls.subscribe(() => {
      history.push([controls.isActive('err-s'), controls.hasError?.('err-s') ?? false])
    })

    // Drive real phase='error' transition through handlePhaseEvent so owner.subscribeActivity fires.
    const handlePhase: unknown = Reflect.get(session, 'handlePhaseEvent')
    expect(typeof handlePhase).toBe('function')
    if (typeof handlePhase === 'function') {
      Reflect.apply(handlePhase, session, ['error'])
    }
    expect(session.snapshot.phase).toBe('error')
    expect(controls.isActive('err-s')).toBe(false)
    expect(controls.hasError?.('err-s')).toBe(true)
    expect(history.at(-1)).toEqual([false, true])

    await controls.hangUp('err-s')
    expect(stopSpy).not.toHaveBeenCalled()

    session.dismissError()
    expect(controls.isActive('err-s')).toBe(false)
    expect(controls.hasError?.('err-s')).toBe(false)
    expect(history.at(-1)).toEqual([false, false])

    // Idle session carrying an error string (e.g. CALL_STOP_UNCONFIRMED) also exposes hasError=true without being active.
    const patchFn: unknown = Reflect.get(session, 'patch')
    expect(typeof patchFn).toBe('function')
    if (typeof patchFn === 'function') {
      Reflect.apply(patchFn, session, [{ phase: 'idle', error: 'mic denied', errorKind: 'media' }])
    }
    expect(controls.isActive('err-s')).toBe(false)
    expect(controls.hasError?.('err-s')).toBe(true)

    // Skydive-owned error is excluded from conversation voice controls.
    if (typeof patchFn === 'function') {
      Reflect.apply(patchFn, session, [{ phase: 'error', error: 'skydive fault', errorKind: 'signaling', errorOwner: 'skydive' }])
    }
    expect(controls.isActive('err-s')).toBe(false)
    expect(controls.hasError?.('err-s')).toBe(false)

    unsubscribe()
  })
})
