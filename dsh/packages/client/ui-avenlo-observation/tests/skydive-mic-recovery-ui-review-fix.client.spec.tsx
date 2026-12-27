// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObservationSettingsView } from '@deepseek-ai/dsh-avenlo-observation/types'
import {
  SkydiveLauncher,
  en,
  zh,
  type ObservationUiKey,
  type SkydiveVoiceBridge,
  type SkydiveVoicePhase,
} from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type LauncherTranslate = ComponentProps<typeof SkydiveLauncher>['t']
const tZh: LauncherTranslate = (key: string) => (key in zh ? zh[key as ObservationUiKey] : key)

function makeSettings(enableControl: boolean): ObservationSettingsView {
  return {
    enableControl,
    ambientEnabled: false,
    ambientCategory: 'idle',
    ambientPaused: true,
    activeObserveSessions: 0,
    activeControlSessions: 0,
  }
}

function setLocationUrl(url: string): () => void {
  const jsdom = Reflect.get(globalThis, 'jsdom') as { reconfigure(options: { url: string }): void }
  const previous = window.location.href
  jsdom.reconfigure({ url })
  return () => { jsdom.reconfigure({ url: previous }) }
}

function setPlatform(platform: string, userAgent?: string): () => void {
  const prevPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform')
  const prevUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
  Object.defineProperty(navigator, 'platform', { configurable: true, value: platform })
  if (userAgent !== undefined) {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent })
  }
  return () => {
    if (prevPlatform !== undefined) Object.defineProperty(navigator, 'platform', prevPlatform)
    if (userAgent !== undefined && prevUserAgent !== undefined) {
      Object.defineProperty(navigator, 'userAgent', prevUserAgent)
    }
  }
}

describe('SkydiveLauncher microphone recovery UI review fixes (F-14)', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    if (root !== undefined) {
      await act(async () => { root?.unmount() })
      root = undefined
    }
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function mountWithError(
    initialErrorCode: string,
    overrides: Partial<ComponentProps<typeof SkydiveLauncher>> = {},
  ) {
    let phase: SkydiveVoicePhase = 'idle'
    let currentErrorCode: string | undefined = initialErrorCode
    const listeners = new Set<Parameters<SkydiveVoiceBridge['subscribe']>[0]>()
    const emit = (next: SkydiveVoicePhase, nextError?: string) => {
      phase = next
      currentErrorCode = nextError
      for (const listener of listeners) listener(next)
    }
    let attempt = 0
    const voice = {
      getPhase: () => phase,
      errorCode: () => currentErrorCode,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      connect: vi.fn((_id?: string) => {
        attempt += 1
        if (attempt === 1) emit('error', initialErrorCode)
        else emit('listening', undefined)
      }),
      toggleMute: vi.fn(),
      mute: vi.fn(),
      stop: vi.fn(async () => { emit('idle', undefined) }),
    } satisfies SkydiveVoiceBridge

    await act(async () => {
      root = createRoot(container)
      root.render(
        <SkydiveLauncher
          t={tZh}
          getSettings={async () => makeSettings(true)}
          watchTarget={(listener) => { listener({ id: 'a', running: false }); return () => {} }}
          prepareControl={async () => {}}
          setControlEnabled={async enabled => makeSettings(enabled)}
          revokeAllGlobal={async () => makeSettings(false)}
          voice={voice}
          {...overrides}
        />,
      )
    })
    const launcher = document.querySelector<HTMLButtonElement>('[data-avenlo-skydive-launcher]')
    if (!launcher) throw new Error('Missing Skydive launcher')
    await vi.waitFor(() => { expect(launcher.disabled).toBe(false) })
    await act(async () => { launcher.click() })
    return { voice, emit }
  }

  it('shows clickable Open Microphone Settings and Reconnect recovery bar on Windows Desktop when mic is blocked', async () => {
    const restoreUrl = setLocationUrl('dsh-app://app/')
    const restorePlatform = setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
    vi.stubGlobal('fetch', fetchMock)

    try {
      const { voice } = await mountWithError('MICROPHONE_BLOCKED')
      const recovery = document.body.querySelector<HTMLElement>('[data-avenlo-skydive-mic-recovery]')
      expect(recovery).not.toBeNull()
      expect(recovery?.textContent).toContain('Windows')

      const settingsBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-settings]')
      const retryBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-retry]')
      expect(settingsBtn).not.toBeNull()
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        settingsBtn?.click()
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenLastCalledWith(
        'plugins/avenlo-voice/microphone-settings',
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'x-avenlo-voice-action': 'microphone-settings' },
        }),
      )

      await act(async () => {
        settingsBtn?.click()
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(recovery?.getAttribute('role')).toBe('alert')
      expect(recovery?.textContent).toContain('Windows')

      await act(async () => { retryBtn?.click() })
      expect(voice.connect).toHaveBeenCalledTimes(2)
      expect(document.body.querySelector('[data-avenlo-skydive-mic-recovery]')).toBeNull()
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('keeps clickable microphone recovery visible on macOS Desktop even when native satellite bar is active', async () => {
    const restoreUrl = setLocationUrl('dsh-app://app/')
    const restorePlatform = setPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)

    try {
      await mountWithError('MICROPHONE_BLOCKED', {
        desktop: {
          subscribe: () => () => {},
          sync: vi.fn(async () => ({ available: true, shortcut: true })),
        },
      })
      const recovery = document.body.querySelector<HTMLElement>('[data-avenlo-skydive-mic-recovery]')
      expect(recovery).not.toBeNull()
      const settingsBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-settings]')
      expect(settingsBtn).not.toBeNull()

      await act(async () => {
        settingsBtn?.click()
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('shows browser permission guidance with Check Microphone and Reconnect on Web when mic is blocked', async () => {
    const restoreUrl = setLocationUrl('http://127.0.0.1:3000/')
    const restorePlatform = setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    const stopTrack = vi.fn()
    const fakeTrack: Pick<MediaStreamTrack, 'readyState' | 'muted' | 'stop'> = {
      readyState: 'live',
      muted: false,
      stop: stopTrack,
    }
    const fakeStream = {
      getAudioTracks: () => [fakeTrack],
      getTracks: () => [fakeTrack],
    }
    const getUserMedia = vi.fn(async () => fakeStream)
    const prevMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })

    try {
      await mountWithError('MICROPHONE_BLOCKED')
      const recovery = document.body.querySelector<HTMLElement>('[data-avenlo-skydive-mic-recovery]')
      expect(recovery).not.toBeNull()
      expect(recovery?.querySelector('[data-avenlo-skydive-mic-settings]')).toBeNull()

      const checkBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-check]')
      const retryBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-retry]')
      expect(checkBtn).not.toBeNull()
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        checkBtn?.click()
        await Promise.resolve()
      })
      expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
      expect(stopTrack).toHaveBeenCalled()
    } finally {
      if (prevMediaDevices !== undefined) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevices)
      else delete (navigator as { mediaDevices?: MediaDevices }).mediaDevices
      restorePlatform()
      restoreUrl()
    }
  })

  it('does not show microphone recovery bar for non-microphone voice errors', async () => {
    const restoreUrl = setLocationUrl('dsh-app://app/')
    const restorePlatform = setPlatform('Win32')
    try {
      await mountWithError('WORKSPACE_ID_REQUIRED')
      expect(document.body.querySelector('[data-avenlo-skydive-mic-recovery]')).toBeNull()
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('maps raw English microphone check exceptions to friendly Chinese guidance without leaking raw messages', async () => {
    const restoreUrl = setLocationUrl('http://127.0.0.1:3000/')
    const restorePlatform = setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    const errors = [
      Object.assign(new Error('Permission denied by browser policy'), { name: 'NotAllowedError' }),
      new Error('API_KEY_REQUIRED: 401 Unauthorized'),
      new TypeError('Failed to fetch upstream endpoint'),
      Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }),
      new Error('Unexpected raw internal English stack detail'),
    ]
    const getUserMedia = vi.fn()
    for (const err of errors) getUserMedia.mockRejectedValueOnce(err)
    const prevMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })

    try {
      await mountWithError('MICROPHONE_BLOCKED')
      const recovery = document.body.querySelector<HTMLElement>('[data-avenlo-skydive-mic-recovery]')
      const checkBtn = recovery?.querySelector<HTMLButtonElement>('[data-avenlo-skydive-mic-check]')
      expect(checkBtn).not.toBeNull()

      const clickCheck = async () => {
        await act(async () => {
          checkBtn?.click()
          await Promise.resolve()
          await Promise.resolve()
        })
      }

      await clickCheck()
      expect(recovery?.textContent).toContain('麦克风权限被拒绝')
      expect(recovery?.textContent).not.toContain('Permission denied')

      await clickCheck()
      expect(recovery?.textContent).toContain('API Key')
      expect(recovery?.textContent).not.toContain('401 Unauthorized')

      await clickCheck()
      expect(recovery?.textContent).toContain('网络连接失败')
      expect(recovery?.textContent).not.toContain('Failed to fetch')

      await clickCheck()
      expect(recovery?.textContent).toContain('未检测到可用的麦克风设备')
      expect(recovery?.textContent).not.toContain('Requested device not found')

      await clickCheck()
      expect(recovery?.textContent).toContain(zh.skydiveMicBrowserHint)
      expect(recovery?.textContent).not.toContain('Unexpected raw internal English stack detail')
    } finally {
      if (prevMediaDevices !== undefined) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevices)
      else delete (navigator as { mediaDevices?: MediaDevices }).mediaDevices
      restorePlatform()
      restoreUrl()
    }
  })

  it('keeps observation zh and en locale keys aligned', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})
