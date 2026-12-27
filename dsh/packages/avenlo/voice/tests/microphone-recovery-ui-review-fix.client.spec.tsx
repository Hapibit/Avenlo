// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MicrophoneRecovery } from '../src/client/MicrophoneRecovery.tsx'
import { en, zh, type LiveVoiceKey } from '../src/client/locales.ts'
import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_ROUTE } from '../src/ids.ts'

const t = (key: LiveVoiceKey): string => zh[key]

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

describe('MicrophoneRecovery UI review fixes (F-14)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows Open Microphone Settings on Windows Desktop and calls host settings endpoint', async () => {
    const restoreUrl = setLocationUrl('dsh-app://app/')
    const restorePlatform = setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<MicrophoneRecovery t={t} />)

      const statuses = screen.getAllByRole('status')
      expect(statuses[0]?.textContent).toContain('Windows')

      const openBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh['recovery.openSettings'] })
      await act(async () => {
        fireEvent.click(openBtn)
        await Promise.resolve()
      })

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenLastCalledWith(
        LIVE_MICROPHONE_SETTINGS_ROUTE,
        expect.objectContaining({
          method: 'POST',
          credentials: 'same-origin',
          headers: { [LIVE_ACTION_HEADER]: 'microphone-settings' },
        }),
      )
      expect(screen.getAllByRole('status').some(el => el.textContent === zh['recovery.settingsOpened'])).toBe(true)

      await act(async () => {
        fireEvent.click(openBtn)
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(screen.getAllByRole('status').some(el => el.textContent?.includes('Windows'))).toBe(true)
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('keeps Open Microphone Settings working on macOS Desktop including missing entitlement state', async () => {
    const restoreUrl = setLocationUrl('dsh-app://app/')
    const restorePlatform = setPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<MicrophoneRecovery hostIssue="missing-audio-entitlement" t={t} />)
      expect(screen.getAllByRole('status')[0]?.textContent).toBe(zh['recovery.missingEntitlement'])

      const openBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh['recovery.openSettings'] })
      const checkBtn = screen.getByRole<HTMLButtonElement>('button', { name: zh['recovery.check'] })
      expect(checkBtn.disabled).toBe(true)

      await act(async () => {
        fireEvent.click(openBtn)
        await Promise.resolve()
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(screen.getAllByRole('status').some(el => el.textContent === zh['recovery.settingsOpened'])).toBe(true)
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('shows actionable browser permission guidance on Web without Desktop OS settings button', () => {
    const restoreUrl = setLocationUrl('http://127.0.0.1:3000/')
    const restorePlatform = setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')

    try {
      render(<MicrophoneRecovery t={t} />)
      expect(screen.queryByRole('button', { name: zh['recovery.openSettings'] })).toBeNull()
      const hint = screen.getAllByRole('status')[0]?.textContent ?? ''
      expect(hint).toBe(zh['recovery.browserHint'])
      expect(hint).toContain('地址栏')
      expect(screen.getByRole<HTMLButtonElement>('button', { name: zh['recovery.check'] }).disabled).toBe(false)
    } finally {
      restorePlatform()
      restoreUrl()
    }
  })

  it('keeps voice zh and en locale keys aligned', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})
