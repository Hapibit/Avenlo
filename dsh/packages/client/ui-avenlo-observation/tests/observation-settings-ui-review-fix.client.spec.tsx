// @vitest-environment jsdom
/** F-18 & V-07 regressions: disabled dependent switch parity and full-width grounding address layout. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

  it('keeps disabled switch CSS track distinct by aria-checked and uses single-column full width for grounding inputs', () => {
    const cssSource = readFileSync(
      resolve(import.meta.dirname, '../src/client/ObservationSettingsPage.module.css'),
      'utf8',
    )
    expect(cssSource).not.toContain('data-ds-dark-theme')
    expect(cssSource).toMatch(
      /\.page\s+button\[role="switch"\]\[aria-checked="true"\]:disabled\s*\{[^}]*--dsw-alias-brand-primary/su,
    )
    expect(cssSource).toMatch(
      /\.page\s+button\[role="switch"\]\[aria-checked="false"\]:disabled\s*\{[^}]*--dsw-alias-border-l3/su,
    )
    const combinedDisabledSelector = new RegExp(
      '\\.page\\s+button\\[role="switch"\\]\\[aria-checked="true"\\]:disabled,'
      + '\\s*\\.page\\s+button\\[role="switch"\\]\\[aria-checked="false"\\]:disabled',
      'su',
    )
    expect(cssSource).not.toMatch(combinedDisabledSelector)
    expect(cssSource).not.toMatch(/\.settingRow\[data-control-inactive="true"\]\s+\.rowMain\s*\{\s*opacity:/su)
    const disabledButtonRule = new RegExp(
      '\\.page\\s+button:not\\(\\[role="switch"\\]\\):not\\(\\[data-avenlo-grounding-discard\\]\\):disabled'
      + '\\s*\\{[^}]*cursor:\\s*not-allowed;[^}]*--dsw-alias-label-dimmed[^}]*0\\.5px\\s+var\\(--dsw-alias-border-l2\\)',
      'su',
    )
    expect(cssSource).toMatch(disabledButtonRule)
    const disabledGhostRule = new RegExp(
      '\\.page\\s+button\\[data-avenlo-grounding-discard\\]:disabled'
      + '\\s*\\{[^}]*cursor:\\s*not-allowed;[^}]*background:\\s*transparent;[^}]*--dsw-alias-label-dimmed[^}]*box-shadow:\\s*none;',
      'su',
    )
    expect(cssSource).toMatch(disabledGhostRule)
    expect(cssSource).toMatch(/\.fieldGrid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/su)
    expect(cssSource).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/u)
    for (const match of cssSource.matchAll(/(\d+)ms/gu)) {
      expect(Number(match[1])).toBeLessThanOrEqual(150)
    }
  })
})
