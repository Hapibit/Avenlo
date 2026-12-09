// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_ROUTE } from '../src/ids.js'
import {
  LiveMicrophoneTester,
  MIC_SILENCE_WARNING_MS,
  rmsToMeterPercent,
} from '../src/client/LiveMicrophoneTester.js'
import { zh, type LiveVoiceKey } from '../src/client/locales.js'
import type { VoiceTranslateFn } from '../src/client/LiveSettingsConnectionSection.js'

const t: VoiceTranslateFn = (key: string) => (key in zh ? zh[key as LiveVoiceKey] : key)

interface FakeTrackHandle {
  readonly track: MediaStreamTrack
  readonly stop: ReturnType<typeof vi.fn>
}

function createFakeAudioTrack(label: string, deviceId = 'mic-1'): FakeTrackHandle {
  const stop = vi.fn()
  const target = new EventTarget()
  const track: MediaStreamTrack = {
    contentHint: '',
    enabled: true,
    id: deviceId,
    kind: 'audio',
    label,
    muted: false,
    onended: null,
    onmute: null,
    onunmute: null,
    readyState: 'live',
    applyConstraints: async () => {},
    clone: () => track,
    getCapabilities: () => ({}),
    getConstraints: () => ({}),
    getSettings: () => ({ deviceId }),
    stop,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  }
  return { track, stop }
}

function createFakeStream(tracks: readonly MediaStreamTrack[]): MediaStream {
  const target = new EventTarget()
  const stream: MediaStream = {
    active: true,
    id: 'fake-stream',
    onaddtrack: null,
    onremovetrack: null,
    addTrack: () => {},
    clone: () => stream,
    getAudioTracks: () => [...tracks],
    getTrackById: (id: string) => tracks.find(item => item.id === id) ?? null,
    getTracks: () => [...tracks],
    getVideoTracks: () => [],
    removeTrack: () => {},
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  }
  return stream
}

interface FakeAudioEnv {
  readonly closeSpy: ReturnType<typeof vi.fn>
  readonly sourceDisconnectSpy: ReturnType<typeof vi.fn>
  readonly analyserDisconnectSpy: ReturnType<typeof vi.fn>
  readonly setSampleByte: (byteValue: number) => void
  readonly flushAnimationFrame: () => void
  readonly cancelRafSpy: ReturnType<typeof vi.fn>
}

function installFakeAudioEnv(initialByte = 128): FakeAudioEnv {
  let currentByte = initialByte
  const closeSpy = vi.fn(async () => {})
  const sourceDisconnectSpy = vi.fn()
  const analyserDisconnectSpy = vi.fn()

  class FakeAudioContext {
    state: AudioContextState = 'running'
    resume = vi.fn(async () => {})
    close = vi.fn(async () => {
      this.state = 'closed'
      await closeSpy()
    })
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: sourceDisconnectSpy,
    }))
    createAnalyser = vi.fn(() => ({
      fftSize: 256,
      smoothingTimeConstant: 0.65,
      disconnect: analyserDisconnectSpy,
      getByteTimeDomainData: (buffer: Uint8Array<ArrayBuffer>) => {
        buffer.fill(currentByte)
      },
    }))
  }

  let nextRafId = 0
  const rafQueue = new Map<number, FrameRequestCallback>()
  const requestRafSpy = vi.fn((cb: FrameRequestCallback) => {
    const id = ++nextRafId
    rafQueue.set(id, cb)
    return id
  })
  const cancelRafSpy = vi.fn((id: number) => {
    rafQueue.delete(id)
  })

  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(requestRafSpy)
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(cancelRafSpy)

  return {
    closeSpy,
    sourceDisconnectSpy,
    analyserDisconnectSpy,
    cancelRafSpy,
    setSampleByte: (byteValue: number) => { currentByte = byteValue },
    flushAnimationFrame: () => {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) {
        cb(performance.now())
      }
    },
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('LiveMicrophoneTester', () => {
  it('captures microphone via getUserMedia({ audio: true }), renders RMS meter + peak, warns on 3s silence, opens privacy settings, and tears down cleanly', async () => {
    vi.useFakeTimers()
    const audioEnv = installFakeAudioEnv(128)
    const { track, stop } = createFakeAudioTrack('USB Condenser Microphone (Realtek)')
    const stream = createFakeStream([track])
    const getUserMedia = vi.fn(async () => stream)
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ opened: true }), { status: 200 }))

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => []),
      },
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<LiveMicrophoneTester t={t} />)

    const meter = screen.getByRole('meter', { name: zh['settings.micTester.meterLabel'] })
    expect(meter.getAttribute('aria-valuenow')).toBe('0')

    // Start test
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['settings.micTester.start'] }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    expect(screen.getByText('USB Condenser Microphone (Realtek)')).toBeTruthy()
    expect(screen.getByRole('button', { name: zh['settings.micTester.stop'] })).toBeTruthy()

    // Flat silent input for 3 seconds shows actionable Windows hint + privacy settings button.
    act(() => {
      audioEnv.flushAnimationFrame()
      vi.advanceTimersByTime(MIC_SILENCE_WARNING_MS)
    })

    expect(screen.getByText(zh['settings.micTester.silenceWarning'])).toBeTruthy()
    const privacyBtn = screen.getByRole('button', { name: zh['settings.micTester.openPrivacySettings'] })
    await act(async () => {
      fireEvent.click(privacyBtn)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledWith(
      LIVE_MICROPHONE_SETTINGS_ROUTE,
      expect.objectContaining({
        method: 'POST',
        headers: { [LIVE_ACTION_HEADER]: 'microphone-settings' },
      }),
    )
    expect(screen.getByText(zh['settings.micTester.settingsOpened'])).toBeTruthy()

    // Audible voice input clears silence warning, raises RMS meter, and records peak.
    audioEnv.setSampleByte(216)
    act(() => {
      audioEnv.flushAnimationFrame()
      audioEnv.flushAnimationFrame()
    })
    expect(screen.queryByText(zh['settings.micTester.silenceWarning'])).toBeNull()
    const activeVal = Number(meter.getAttribute('aria-valuenow'))
    expect(activeVal).toBeGreaterThan(40)
    const expectedPeak = rmsToMeterPercent((216 - 128) / 128)
    expect(screen.getByText(zh['settings.micTester.peakLevel'].replace('{peak}', String(expectedPeak)))).toBeTruthy()

    // Clicking Stop tears down tracks, cancels rAF, disconnects nodes, and closes AudioContext.
    fireEvent.click(screen.getByRole('button', { name: zh['settings.micTester.stop'] }))
    expect(stop).toHaveBeenCalledOnce()
    expect(audioEnv.cancelRafSpy).toHaveBeenCalled()
    expect(audioEnv.sourceDisconnectSpy).toHaveBeenCalledOnce()
    expect(audioEnv.analyserDisconnectSpy).toHaveBeenCalledOnce()
    expect(audioEnv.closeSpy).toHaveBeenCalledOnce()
    expect(meter.getAttribute('aria-valuenow')).toBe('0')
  })

  it('falls back to enumerateDevices() when track.label is empty and tears down cleanly on unmount', async () => {
    const audioEnv = installFakeAudioEnv(180)
    const { track, stop } = createFakeAudioTrack('', 'win-mic-42')
    const stream = createFakeStream([track])
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => [
          { kind: 'audioinput', deviceId: 'win-mic-42', label: 'Array Microphone (Intel Smart Sound)' },
        ]),
      },
    })

    const view = render(<LiveMicrophoneTester t={t} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['settings.micTester.start'] }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByText('Array Microphone (Intel Smart Sound)')).toBeTruthy()

    view.unmount()
    expect(stop).toHaveBeenCalledOnce()
    expect(audioEnv.cancelRafSpy).toHaveBeenCalled()
    expect(audioEnv.closeSpy).toHaveBeenCalledOnce()
  })

  it('stops late-resolving getUserMedia tracks if component unmounts mid-capture and reports NotAllowedError cleanly', async () => {
    const deferred = Promise.withResolvers<MediaStream>()
    const { track, stop } = createFakeAudioTrack('Late Mic')
    const stream = createFakeStream([track])
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(() => deferred.promise),
      },
    })

    const view = render(<LiveMicrophoneTester t={t} />)
    fireEvent.click(screen.getByRole('button', { name: zh['settings.micTester.start'] }))
    view.unmount()

    await act(async () => {
      deferred.resolve(stream)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(stop).toHaveBeenCalledOnce()

    // Permission denial shows localized error alert.
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          throw new DOMException('Denied', 'NotAllowedError')
        }),
      },
    })
    render(<LiveMicrophoneTester t={t} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh['settings.micTester.start'] }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toBe(zh['settings.micTester.permissionDenied'])
  })
})
