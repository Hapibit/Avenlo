// @vitest-environment jsdom
/** F-18 & V-07 regressions: disabled dependent switch parity and full-width grounding address layout. */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ObservationSettingsView } from '@deepseek-ai/dsh-avenlo-observation/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ObservationSettingsPage,
  zh,
  type ObservationUiKey,
} from '../src/client/index.ts'

afterEach(cleanup)

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, unknown>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

describe('F-18 & V-07 UI review fixes (ObservationSettingsPage switch parity & single-column grounding)', () => {
  it('links dependent coDrive/spotlight aria-checked state with enableControl so disabled switches never contradict OFF visual state', async () => {
    let current: ObservationSettingsView & {
      coDriveEnabled?: boolean
      spotlightEnabled?: boolean
    } = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
      coDriveEnabled: true,
      spotlightEnabled: true,
    }

    const setControlEnabled = vi.fn(async (enabled: boolean) => {
      current = { ...current, enableControl: enabled }
      return { ...current }
    })
    const setFeatureSettings = vi.fn(async (patch: Partial<typeof current>) => {
      current = { ...current, ...patch }
      return { ...current }
    })

    const view = render(
      <ObservationSettingsPage
        t={formatZh as never}
        getSettings={async () => ({ ...current })}
        setControlEnabled={setControlEnabled}
        revokeAllGlobal={async () => ({ ...current })}
        setFeatureSettings={setFeatureSettings}
      />,
    )

    await act(async () => { await Promise.resolve() })

    const coDriveCard = view.container.querySelector('[data-avenlo-settings-card="codrive"]')
    const switches = coDriveCard?.querySelectorAll<HTMLButtonElement>('button[role="switch"]')
    const coDriveSwitch = switches?.[0]
    const spotlightSwitch = switches?.[1]
    expect(coDriveCard?.getAttribute('data-control-inactive')).toBe('true')
    expect(coDriveSwitch?.disabled).toBe(true)
    expect(spotlightSwitch?.disabled).toBe(true)
    expect(coDriveSwitch?.getAttribute('aria-checked')).toBe('false')
    expect(spotlightSwitch?.getAttribute('aria-checked')).toBe('false')

    const masterSwitch = view.container.querySelector<HTMLButtonElement>('[data-avenlo-settings-card="control"] button[role="switch"]')
    expect(masterSwitch).not.toBeNull()
    await act(async () => { fireEvent.click(masterSwitch!) })

    expect(coDriveCard?.getAttribute('data-control-inactive')).toBeNull()
    expect(coDriveSwitch?.disabled).toBe(false)
    expect(spotlightSwitch?.disabled).toBe(false)
    expect(coDriveSwitch?.getAttribute('aria-checked')).toBe('true')
    expect(spotlightSwitch?.getAttribute('aria-checked')).toBe('true')
  })

  it('disables grounding save when clean, rejects invalid URLs inline, and allows valid http/https saves', async () => {
    const setFeatureSettings = vi.fn(async (patch: { groundingEndpoint?: string; groundingModel?: string }) => ({
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind' as const,
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
      groundingEndpoint: patch.groundingEndpoint ?? '',
      groundingModel: patch.groundingModel ?? '',
    }))
    const view = render(
      <ObservationSettingsPage
        t={formatZh as never}
        getSettings={async () => ({
          enableControl: true,
          ambientEnabled: false,
          ambientCategory: 'blind' as const,
          ambientPaused: true,
          activeObserveSessions: 0,
          activeControlSessions: 0,
          groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
          groundingModel: 'UI-TARS-1.5-7B',
        })}
        setControlEnabled={vi.fn()}
        revokeAllGlobal={vi.fn()}
        setFeatureSettings={setFeatureSettings}
      />,
    )
    await act(async () => { await Promise.resolve() })

    const groundingCard = view.container.querySelector('[data-avenlo-settings-card="grounding"]')!
    const summary = groundingCard.querySelector('summary')!
    await act(async () => { fireEvent.click(summary) })
    const endpointInput = groundingCard.querySelector<HTMLInputElement>('[data-avenlo-grounding-endpoint]')!
    const saveBtn = groundingCard.querySelector<HTMLButtonElement>('[data-avenlo-grounding-save]')!
    expect(saveBtn.disabled).toBe(true)

    await act(async () => { fireEvent.change(endpointInput, { target: { value: 'ftp://bad.example/api' } }) })
    expect(saveBtn.disabled).toBe(true)
    expect(groundingCard.querySelector('[data-avenlo-grounding-error]')?.textContent).toBe(zh.settingsGroundingEndpointInvalid)
    expect(endpointInput.getAttribute('aria-invalid')).toBe('true')
    await act(async () => { fireEvent.click(saveBtn) })
    expect(setFeatureSettings).not.toHaveBeenCalled()

    await act(async () => { fireEvent.change(endpointInput, { target: { value: 'https://vision.example/v1/chat/completions' } }) })
    expect(saveBtn.disabled).toBe(false)
    expect(groundingCard.querySelector('[data-avenlo-grounding-error]')).toBeNull()
    await act(async () => { fireEvent.click(saveBtn) })
    expect(setFeatureSettings).toHaveBeenCalledWith(
      { groundingEndpoint: 'https://vision.example/v1/chat/completions', groundingModel: 'UI-TARS-1.5-7B' },
      expect.any(AbortSignal),
    )
  })
})
