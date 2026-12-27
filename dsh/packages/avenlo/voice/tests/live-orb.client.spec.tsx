// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FluidVoiceOrb, isDarkVoiceTheme, selectOrbPalette } from '../src/client/FluidVoiceOrb.tsx'
import { LiveChip, type LiveChipBaseProps, type LiveChipSession } from '../src/client/LiveChip.tsx'
import { MicrophoneRecovery } from '../src/client/MicrophoneRecovery.tsx'
import { zh } from '../src/client/locales.ts'
import { LiveClientSession, type LiveClientListener, type LiveClientState } from '../src/client/session.ts'

function createFakeLiveSession(initial: Partial<LiveClientState>): {
  session: LiveChipSession
  patch: (next: Partial<LiveClientState>) => void
  spies: {
    toggleMute: ReturnType<typeof vi.fn>
    interrupt: ReturnType<typeof vi.fn>
    dismissError: ReturnType<typeof vi.fn>
  }
} {
  let state: LiveClientState = {
    phase: 'idle',
    muted: false,
    inputLevel: 0,
    outputLevel: 0,
    voice: 'Tina',
    receipts: [],
    ...initial,
  }
  const listeners = new Set<LiveClientListener>()
  const patch = (next: Partial<LiveClientState>): void => {
    state = { ...state, ...next }
    for (const listener of listeners) listener(state)
  }
  const toggleMute = vi.fn(() => { patch({ muted: !state.muted, phase: !state.muted ? 'muted' : 'listening' }) })
  const interrupt = vi.fn()
  const dismissError = vi.fn(() => { patch({ phase: 'idle', error: undefined, errorKind: undefined }) })
  const session: LiveChipSession = {
    get snapshot() { return state },
    subscribe(listener: LiveClientListener) {
      listeners.add(listener)
      listener(state)
      return () => { listeners.delete(listener) }
    },
    refreshStatus: vi.fn(() => Promise.resolve()),
    retryPlayback: vi.fn(),
    toggleMute,
    interrupt,
    start: vi.fn(() => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    retryStop: vi.fn(() => Promise.resolve()),
    dismissError,
  }
  return { session, patch, spies: { toggleMute, interrupt, dismissError } }
}

const t: LiveChipBaseProps['t'] = (key: string, params?: Record<string, unknown>) => {
  const raw = key in zh ? zh[key as keyof typeof zh] : key
  return params === undefined
    ? raw
    : raw.replaceAll(/\{(\w+)\}/gu, (_, name: string) => {
      const value = params[name]
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : `{${name}}`
    })
}

function makeLiveProps(session: LiveChipSession): LiveChipBaseProps {
  return {
    sessionId: 'session-1',
    t,
    liveOf: () => session,
  }
}

describe('inline voice call controls', () => {
  afterEach(cleanup)

  it('shows that the latest reply is available in chat and keeps the call open', () => {
    const { session, patch } = createFakeLiveSession({ phase: 'listening', replyTextOnly: true })
    render(<LiveChip {...makeLiveProps(session)} />)
    expect(screen.getByText(zh['status.replyTextOnly'])).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain(zh['status.replyTextOnly'])
    expect(screen.getByRole('button', { name: zh['chip.ariaActive'] })).toBeTruthy()
    act(() => { patch({ replyTextOnly: undefined }) })
    expect(screen.queryByText(zh['status.replyTextOnly'])).toBeNull()
  })

  it('uses the original glyph position for the reactive orb and hangs up from the same button', () => {
    const { session, patch } = createFakeLiveSession({})
    render(<LiveChip {...makeLiveProps(session)} />)
    expect(screen.getByRole('button', { name: zh['chip.aria'] }).querySelector('svg')).not.toBeNull()

    act(() => { patch({ phase: 'listening', inputLevel: 0.65, transcript: { role: 'user', text: 'Partial speech', final: false } }) })
    const trigger = screen.getByRole('button', { name: zh['chip.ariaActive'] })
    const orb = trigger.querySelector<HTMLElement>('[data-live-voice-orb]')
    expect(orb?.dataset.phase).toBe('listening')
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.650')
    expect(orb?.querySelector('canvas')?.style.width).toBe('20px')
    expect(trigger.firstElementChild).toBe(orb)
    expect(screen.queryByText('Partial speech')).toBeNull()

    act(() => { patch({ phase: 'speaking', outputLevel: 0.8 }) })
    expect(orb?.dataset.phase).toBe('speaking')
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.800')
    fireEvent.click(trigger)
    expect(session.stop).toHaveBeenCalledOnce()
  })

  it('provides compact mute, interruption and playback recovery while a call is active', () => {
    const { session, patch, spies } = createFakeLiveSession({ phase: 'speaking', mediaWarning: 'media.playbackBlocked' })
    render(<LiveChip {...makeLiveProps(session)} />)
    fireEvent.click(screen.getByRole('button', { name: zh['action.interrupt'] }))
    fireEvent.click(screen.getByRole('button', { name: zh['action.resumeAudio'] }))
    fireEvent.click(screen.getByRole('button', { name: zh['action.mute'] }))
    expect(spies.interrupt).toHaveBeenCalledOnce()
    expect(session.retryPlayback).toHaveBeenCalledOnce()
    expect(spies.toggleMute).toHaveBeenCalledOnce()
    const unmute = screen.getByRole('button', { name: zh['action.unmute'] })
    expect(unmute.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-live-voice-orb]')).not.toBeNull()
    fireEvent.click(unmute)
    expect(spies.toggleMute).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: zh['action.mute'] }).getAttribute('aria-pressed')).toBe('false')
    act(() => { patch({ mediaWarning: undefined }) })
    expect(screen.queryByRole('button', { name: zh['action.resumeAudio'] })).toBeNull()
  })

  it('exposes separate end-call and mute buttons with matching titles and no Space shortcut hijack on hangup', () => {
    const { session, spies } = createFakeLiveSession({ phase: 'listening' })
    render(<LiveChip {...makeLiveProps(session)} />)

    const endBtn = screen.getByRole('button', { name: zh['chip.ariaActive'] })
    const muteBtn = screen.getByRole('button', { name: zh['action.mute'] })

    expect(endBtn).not.toBe(muteBtn)
    expect(endBtn.getAttribute('title')).toBe(zh['chip.ariaActive'])
    expect(muteBtn.getAttribute('title')).toBe(zh['action.mute'])
    expect(endBtn.getAttribute('aria-keyshortcuts')).toBe('Escape')

    const spaceOnEnd = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    endBtn.dispatchEvent(spaceOnEnd)
    expect(spaceOnEnd.defaultPrevented).toBe(false)
    expect(spies.toggleMute).not.toHaveBeenCalled()

    fireEvent.click(muteBtn)
    expect(spies.toggleMute).toHaveBeenCalledOnce()
    expect(session.stop).not.toHaveBeenCalled()

    fireEvent.click(endBtn)
    expect(session.stop).toHaveBeenCalledOnce()
  })

  it('keeps retry and close beside the button when an idle call fails', () => {
    const { session, spies } = createFakeLiveSession({
      error: 'API key missing',
      errorKind: 'auth',
    })
    render(<LiveChip {...makeLiveProps(session)} />)
    const chip = document.querySelector('[data-live-voice-chip]')
    const popover = chip?.querySelector('[data-live-voice-error-popover]')
    const alert = screen.getByRole('alert')
    expect(popover).not.toBeNull()
    expect(popover?.contains(alert)).toBe(true)
    expect(chip?.contains(alert)).toBe(true)
    expect(alert.textContent).toBe(zh['error.friendly.auth'])
    expect(chip?.querySelector('canvas')).toBeNull()

    const retryBtn = screen.getByRole('button', { name: zh['action.retry'] })
    const dismissBtn = screen.getByRole('button', { name: zh['action.dismiss'] })
    expect(popover?.contains(retryBtn)).toBe(true)
    expect(popover?.contains(dismissBtn)).toBe(true)
    fireEvent.click(retryBtn)
    expect(session.start).toHaveBeenCalledOnce()
    const trigger = screen.getByRole('button', { name: zh['chip.aria'] })
    expect(trigger.hasAttribute('data-error')).toBe(true)
    fireEvent.click(dismissBtn)
    expect(spies.dismissError).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(chip?.querySelector('[data-live-voice-error-popover]')).toBeNull()
    expect(trigger.hasAttribute('data-error')).toBe(false)
  })

  it('treats phase=error as inactive (no orb or mute) and keeps retry/dismiss actions visible', () => {
    const { session, spies } = createFakeLiveSession({
      phase: 'error',
      error: 'signaling down',
      errorKind: 'signaling',
    })
    render(<LiveChip {...makeLiveProps(session)} />)
    const trigger = screen.getByRole('button', { name: zh['chip.aria'] })
    expect(trigger.getAttribute('aria-pressed')).toBe('false')
    expect(trigger.hasAttribute('data-live')).toBe(false)
    expect(trigger.hasAttribute('data-error')).toBe(true)
    expect(document.querySelector('[data-live-voice-orb]')).toBeNull()
    expect(screen.queryByRole('button', { name: zh['action.mute'] })).toBeNull()
    expect(screen.queryByRole('button', { name: zh['chip.ariaActive'] })).toBeNull()

    const popover = document.querySelector('[data-live-voice-error-popover]')
    expect(popover).not.toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(zh['error.friendly.signaling'])
    fireEvent.click(screen.getByRole('button', { name: zh['action.retry'] }))
    expect(session.start).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: zh['action.dismiss'] }))
    expect(spies.dismissError).toHaveBeenCalledOnce()
  })

  it('reconciles via retryStop before redialing on CALL_STOP_UNCONFIRMED and surfaces failed reconciliation without redial', async () => {
    const order: string[] = []
    const { session, patch } = createFakeLiveSession({
      error: '上次语音启动或停止结果未确认',
      errorKind: 'network',
      errorCode: 'CALL_STOP_UNCONFIRMED',
    })
    session.retryStop = vi.fn(async () => {
      order.push('retryStop-fail')
      throw new Error('host unreachable')
    })
    session.start = vi.fn(async () => {
      order.push('start')
    })

    render(<LiveChip {...makeLiveProps(session)} />)
    const retryButton = screen.getByRole('button', { name: zh['action.retry'] })
    await act(async () => {
      fireEvent.click(retryButton)
      await Promise.resolve()
    })
    expect(order).toEqual(['retryStop-fail'])
    expect(session.start).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(zh['connection.error.CALL_STOP_UNCONFIRMED'])

    session.retryStop = vi.fn(async () => {
      order.push('retryStop-ok')
      patch({ error: undefined, errorKind: undefined, errorCode: undefined })
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['action.retry'] }))
      await Promise.resolve()
    })
    expect(order).toEqual(['retryStop-fail', 'retryStop-ok', 'start'])
    expect(session.start).toHaveBeenCalledOnce()
  })

  it('keeps the local microphone check reachable after a permission error', () => {
    const { session } = createFakeLiveSession({
      error: 'Microphone denied',
      errorKind: 'media',
      microphoneBlocked: true,
    })
    render(<LiveChip {...makeLiveProps(session)} />)
    const chip = document.querySelector('[data-live-voice-chip]')
    const details = chip?.querySelector('details')
    expect(details?.open).toBe(false)
    const summary = details?.querySelector('summary')
    if (!summary) throw new Error('microphone help is missing')
    fireEvent.click(summary)
    expect(details?.open).toBe(true)
    expect(screen.getByRole('button', { name: zh['recovery.check'] })).toBeTruthy()
  })

  it('reports companion silence and preserves active controls when a call shows an error', () => {
    const { session, patch } = createFakeLiveSession({ phase: 'listening', silent: true })
    render(<LiveChip {...makeLiveProps(session)} />)
    expect(screen.getByRole('status').textContent).toContain(zh['status.silent'])
    act(() => { patch({ phase: 'speaking', silent: false, error: 'private provider text', errorKind: 'network' }) })
    expect(screen.getByRole('alert').textContent).toBe(zh['error.friendly.network'])
    const trigger = screen.getByRole('button', { name: zh['chip.ariaActive'] })
    expect(trigger.querySelector('canvas')).not.toBeNull()
    expect(screen.getByRole('button', { name: zh['action.interrupt'] })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['action.mute'] })).toBeTruthy()
  })

  it('renders status from the current session when the chip is reused', () => {
    const first = createFakeLiveSession({ phase: 'listening' })
    const second = createFakeLiveSession({})
    const liveOf = (id: string) => id === 'first' ? first.session : second.session
    const { rerender } = render(<LiveChip sessionId="first" t={t} liveOf={liveOf} />)
    expect(screen.getByRole('button', { name: zh['chip.ariaActive'] })).toBeTruthy()
    rerender(<LiveChip sessionId="second" t={t} liveOf={liveOf} />)
    expect(screen.getByRole('button', { name: zh['chip.aria'] })).toBeTruthy()
    expect(document.querySelector('[data-live-voice-orb]')).toBeNull()
  })

  it('pauses FluidVoiceOrb RAF when document is hidden and reduces harmonic steps for size <= 28', () => {
    const prevUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0', configurable: true })
    let hiddenState = false
    Object.defineProperty(document, 'hidden', { get: () => hiddenState, configurable: true })

    let nextRafId = 1
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    const reqSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id)
    })

    const lineToCounts: number[] = []
    let currentLineTos = 0
    const origGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')
    Reflect.set(HTMLCanvasElement.prototype, 'getContext', () => ({
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      beginPath: vi.fn(() => { currentLineTos = 0 }),
      arc: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(() => { currentLineTos += 1 }),
      closePath: vi.fn(() => { lineToCounts.push(currentLineTos) }),
      stroke: vi.fn(),
      save: vi.fn(),
      clip: vi.fn(),
      restore: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      globalCompositeOperation: 'source-over',
    }))

    try {
      const small = render(<FluidVoiceOrb phase="listening" size={20} />)
      expect(reqSpy).toHaveBeenCalledTimes(1)
      const firstCb = [...rafCallbacks.values()][0]
      if (firstCb === undefined) throw new Error('expected first RAF callback')
      rafCallbacks.clear()
      firstCb(16)
      // 3 harmonic rings at 32 steps each.
      expect(lineToCounts).toEqual([32, 32, 32])
      expect(reqSpy).toHaveBeenCalledTimes(2)

      // Switching document.hidden to true cancels pending RAF and pauses scheduling.
      hiddenState = true
      document.dispatchEvent(new Event('visibilitychange'))
      expect(cancelSpy).toHaveBeenCalledOnce()
      expect(rafCallbacks.size).toBe(0)

      // Becoming visible resumes RAF.
      hiddenState = false
      document.dispatchEvent(new Event('visibilitychange'))
      expect(reqSpy).toHaveBeenCalledTimes(3)
      small.unmount()

      // Larger orb (size > 28) retains full 96-step harmonic rings.
      lineToCounts.length = 0
      const large = render(<FluidVoiceOrb phase="speaking" size={104} />)
      const largeCb = [...rafCallbacks.values()][0]
      if (largeCb === undefined) throw new Error('expected large orb RAF callback')
      rafCallbacks.clear()
      largeCb(32)
      expect(lineToCounts).toEqual([96, 96, 96])
      large.unmount()
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: prevUserAgent, configurable: true })
      delete (document as { hidden?: boolean }).hidden
      if (origGetContext !== undefined) {
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', origGetContext)
      }
      reqSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it('triggers a single lightweight FluidVoiceOrb redraw on phase or energy changes under prefers-reduced-motion', () => {
    const prevUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0', configurable: true })
    let nextRafId = 1
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    const reqSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id)
    })
    const matchMediaMock = vi.fn().mockReturnValue({ matches: true })
    vi.stubGlobal('matchMedia', matchMediaMock)

    const clearRect = vi.fn()
    const origGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')
    Reflect.set(HTMLCanvasElement.prototype, 'getContext', () => ({
      setTransform: vi.fn(),
      clearRect,
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
      save: vi.fn(),
      clip: vi.fn(),
      restore: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      globalCompositeOperation: 'source-over',
    }))

    try {
      const view = render(<FluidVoiceOrb phase="listening" energy={0.1} size={40} />)
      expect(reqSpy).toHaveBeenCalledTimes(1)
      const mountCb = [...rafCallbacks.values()][0]
      if (mountCb === undefined) throw new Error('expected initial reduced-motion RAF')
      rafCallbacks.clear()
      mountCb(16)
      expect(clearRect).toHaveBeenCalledTimes(1)
      // Reduced motion must NOT loop continuously after initial draw.
      expect(reqSpy).toHaveBeenCalledTimes(1)

      view.rerender(<FluidVoiceOrb phase="speaking" energy={0.1} size={40} />)
      expect(reqSpy).toHaveBeenCalledTimes(2)
      const phaseCb = [...rafCallbacks.values()][0]
      if (phaseCb === undefined) throw new Error('expected redraw after phase update')
      rafCallbacks.clear()
      phaseCb(32)
      expect(clearRect).toHaveBeenCalledTimes(2)
      expect(reqSpy).toHaveBeenCalledTimes(2)

      view.rerender(<FluidVoiceOrb phase="speaking" energy={0.8} size={40} />)
      expect(reqSpy).toHaveBeenCalledTimes(3)
      const energyCb = [...rafCallbacks.values()][0]
      if (energyCb === undefined) throw new Error('expected redraw after energy update')
      rafCallbacks.clear()
      energyCb(48)
      expect(clearRect).toHaveBeenCalledTimes(3)
      expect(reqSpy).toHaveBeenCalledTimes(3)

      view.unmount()
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: prevUserAgent, configurable: true })
      if (origGetContext !== undefined) {
        Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', origGetContext)
      }
      vi.unstubAllGlobals()
      reqSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it('clears retryStopError across sessionId switches and prevents duplicate live.start calls while pending', async () => {
    const first = createFakeLiveSession({
      phase: 'idle',
      error: 'previous stop unconfirmed',
      errorCode: 'CALL_STOP_UNCONFIRMED',
    })
    first.session.retryStop = vi.fn(async () => {
      throw new Error('still unconfirmed')
    })

    let resolveSecondStart!: () => void
    const second = createFakeLiveSession({ phase: 'idle' })
    second.session.start = vi.fn(() => new Promise<void>((resolve) => { resolveSecondStart = resolve }))

    const liveOf = (id: string) => id === 'first' ? first.session : second.session
    const { rerender } = render(<LiveChip sessionId="first" t={t} liveOf={liveOf} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['action.retry'] }))
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['connection.error.CALL_STOP_UNCONFIRMED'])

    // Switching to an idle second session must clear the stale retryStopError from the first session.
    rerender(<LiveChip sessionId="second" t={t} liveOf={liveOf} />)
    expect(screen.queryByRole('alert')).toBeNull()

    // Synchronous double-click on the trigger calls live.start() only once while pending.
    const trigger = screen.getByRole('button', { name: zh['chip.aria'] })
    act(() => {
      trigger.click()
      trigger.click()
    })
    expect(second.session.start).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSecondStart()
      await Promise.resolve()
    })
    // After settling, starting again is permitted.
    act(() => {
      trigger.click()
    })
    expect(second.session.start).toHaveBeenCalledTimes(2)
    resolveSecondStart()
  })

  it('switches FluidVoiceOrb palettes for light/dark themes via color-scheme and prefers-color-scheme', () => {
    document.documentElement.style.colorScheme = ''
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }))

    try {
      expect(isDarkVoiceTheme()).toBe(false)
      const lightListening = selectOrbPalette('listening')

      document.documentElement.style.colorScheme = 'dark'
      expect(isDarkVoiceTheme()).toBe(true)
      const darkListening = selectOrbPalette('listening')
      expect(darkListening.coreInner).not.toBe(lightListening.coreInner)
      expect(darkListening.rim).not.toBe(lightListening.rim)

      document.documentElement.style.colorScheme = ''
      vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }))
      expect(isDarkVoiceTheme()).toBe(true)

      // Explicit light color-scheme overrides OS prefers-color-scheme: dark.
      document.documentElement.style.colorScheme = 'light'
      expect(isDarkVoiceTheme()).toBe(false)
    } finally {
      document.documentElement.style.colorScheme = ''
      vi.unstubAllGlobals()
    }
  })

  it('guards MicrophoneRecovery against rapid clicks and ignores AbortError on unmount', async () => {
    let rejectMic!: (err: Error) => void
    let micCalls = 0
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(() => {
          micCalls += 1
          return new Promise<MediaStream>((_resolve, reject) => { rejectMic = reject })
        }),
      },
    })

    try {
      const view = render(<MicrophoneRecovery t={t} />)
      const checkBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh['recovery.check'] })
      act(() => {
        checkBtn.click()
        checkBtn.click()
      })
      expect(micCalls).toBe(1)
      expect(checkBtn.disabled).toBe(true)

      view.unmount()
      await act(async () => {
        rejectMic(new DOMException('Aborted', 'AbortError'))
        await Promise.resolve()
      })
    } finally {
      if (originalMediaDevices !== undefined) {
        Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
      } else {
        delete (navigator as { mediaDevices?: MediaDevices }).mediaDevices
      }
    }
  })

  it('localizes LiveChip preflight errors using OpenAI-compatible copy when provider is openai-compatible and preserves Aliyun copy otherwise', async () => {
    const { session, patch } = createFakeLiveSession({
      provider: 'openai-compatible',
      error: 'Invalid base URL',
      errorKind: 'signaling',
      errorCode: 'INVALID_BASE_URL',
    })
    render(<LiveChip {...makeLiveProps(session)} />)
    expect(screen.getByRole('alert').textContent).toBe(zh['settings.openai.errorInvalidBaseUrl'])

    act(() => {
      patch({
        provider: 'openai-compatible',
        error: 'API key required',
        errorKind: 'auth',
        errorCode: 'API_KEY_REQUIRED',
      })
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['settings.openai.errorApiKeyRequired'])

    act(() => {
      patch({
        provider: 'openai-compatible',
        error: 'API key invalid',
        errorKind: 'auth',
        errorCode: 'API_KEY_INVALID',
      })
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['settings.openai.errorApiKeyInvalid'])

    act(() => {
      patch({
        provider: 'aliyun',
        error: 'Invalid base URL',
        errorKind: 'signaling',
        errorCode: 'INVALID_BASE_URL',
      })
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['connection.error.INVALID_BASE_URL'])

    act(() => {
      patch({
        provider: 'aliyun',
        error: 'API key required',
        errorKind: 'auth',
        errorCode: 'API_KEY_REQUIRED',
      })
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['connection.error.API_KEY_REQUIRED'])
    cleanup()

    // Also verify real LiveClientSession propagates status.provider.kind into LiveClientState on preflight failure.
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ready: false,
      provider: {
        kind: 'openai-compatible',
        ready: false,
        error: 'OpenAI-compatible voice base URL must be https:// or a local http:// loopback address.',
        errorCode: 'INVALID_BASE_URL',
      },
      voices: [],
      defaultVoice: 'alloy',
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    class FakeAudioContext {
      state = 'running'
      addEventListener = vi.fn()
      removeEventListener = vi.fn()
      resume = vi.fn(async () => {})
      close = vi.fn(async () => {})
    }
    vi.stubGlobal('AudioContext', FakeAudioContext)

    const liveSession = new LiveClientSession('session-openai-preflight')
    try {
      render(<LiveChip sessionId="session-openai-preflight" t={t} liveOf={() => liveSession} />)
      await act(async () => {
        await liveSession.start()
      })
      expect(liveSession.snapshot.provider).toBe('openai-compatible')
      expect(liveSession.snapshot.errorCode).toBe('INVALID_BASE_URL')
      expect(screen.getByRole('alert').textContent).toBe(zh['settings.openai.errorInvalidBaseUrl'])
    } finally {
      liveSession.dispose()
      vi.unstubAllGlobals()
    }
  })

  it('renders full controls for pet-owned calls, disables trigger during Skydive calls, and surfaces post-pet CALL_BUSY errors', async () => {
    const pet = createFakeLiveSession({ phase: 'listening' })
    Object.assign(pet.session, { callOwner: 'pet' as const })
    render(<LiveChip {...makeLiveProps(pet.session)} />)
    expect(screen.getByRole('button', { name: zh['chip.ariaActive'] })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['action.mute'] })).toBeTruthy()
    cleanup()

    const skydive = createFakeLiveSession({ phase: 'listening' })
    Object.assign(skydive.session, { callOwner: 'skydive' as const })
    render(<LiveChip {...makeLiveProps(skydive.session)} />)
    const locked = screen.getByRole<HTMLButtonElement>('button', { name: zh['chip.skydiveActive'] })
    expect(locked.disabled).toBe(true)
    expect(locked.hasAttribute('data-live-skydive')).toBe(true)
    cleanup()

    const idle = createFakeLiveSession({ phase: 'idle' })
    render(<LiveChip {...makeLiveProps(idle.session)} isSkydiveActive={() => true} />)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh['chip.skydiveActive'] }).disabled).toBe(true)
    cleanup()

    // Real LiveClientSession resets callIntent on stop and records errorOwner on rejected dials.
    const live = new LiveClientSession('chat-after-pet', undefined, () => false)
    try {
      await live.stop()
      await live.start()
      expect(live.callOwner).toBe('chat')
      expect(live.snapshot.errorCode).toBe('CALL_BUSY')
      expect(live.snapshot.errorOwner).toBe('chat')
      render(<LiveChip sessionId="chat-after-pet" t={t} liveOf={() => live} />)
      expect(screen.getByRole('alert').textContent).toBe(zh['connection.error.CALL_BUSY'])
    } finally {
      live.dispose()
    }
  })

  it('isolates 60Hz inputLevel and outputLevel updates to LiveChipOrb without re-rendering LiveChip', () => {
    const { session, patch } = createFakeLiveSession({ phase: 'listening', inputLevel: 0.1 })
    const liveOfSpy = vi.fn(() => session)
    render(<LiveChip sessionId="session-perf" t={t} liveOf={liveOfSpy} />)
    const orb = document.querySelector<HTMLElement>('[data-live-voice-orb]')
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.100')

    liveOfSpy.mockClear()
    act(() => {
      patch({ inputLevel: 0.35 })
      patch({ inputLevel: 0.62 })
      patch({ inputLevel: 0.84 })
    })
    expect(liveOfSpy).not.toHaveBeenCalled()
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.840')

    // Discrete phase change still re-renders LiveChip as expected.
    act(() => { patch({ phase: 'speaking', outputLevel: 0.91 }) })
    expect(liveOfSpy).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: zh['action.interrupt'] })).toBeTruthy()
    expect(orb?.dataset.phase).toBe('speaking')
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.910')

    // 60Hz outputLevel updates during speaking also stay isolated to LiveChipOrb.
    liveOfSpy.mockClear()
    act(() => {
      patch({ outputLevel: 0.42 })
      patch({ outputLevel: 0.77 })
    })
    expect(liveOfSpy).not.toHaveBeenCalled()
    expect(orb?.style.getPropertyValue('--orb-energy')).toBe('0.770')
  })
})
