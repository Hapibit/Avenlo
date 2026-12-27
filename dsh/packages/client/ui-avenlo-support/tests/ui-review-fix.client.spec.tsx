// @vitest-environment jsdom
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SupportMenu, type SupportMenuProps } from '../src/client/SupportMenu.tsx'
import { zh, type SupportKey } from '../src/client/locales.ts'

const globals = {} as GlobalStandardProps

function makeTranslator(dict: Record<SupportKey, string>): SupportMenuProps['t'] {
  return (key, params) => {
    let text = dict[key as SupportKey] ?? key
    if (params !== undefined) {
      for (const [paramKey, value] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(value))
      }
    }
    return text
  }
}

describe('SupportMenu UI review fixes', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('opens Settings -> Models directly via openSettings("models") instead of openOnboarding("models")', () => {
    const openSettings = vi.fn()
    const openOnboarding = vi.fn()

    render(
      <SupportMenu
        {...globals}
        wide
        settingsOpen={false}
        openSettings={openSettings}
        openOnboarding={openOnboarding}
        t={makeTranslator(zh)}
      />,
    )

    const trigger = screen.getByRole('button', { name: zh.trigger })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.help }))
    expect(screen.getByRole('dialog', { name: zh.helpTitle })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.apiKey }))

    expect(openSettings).toHaveBeenCalledExactlyOnceWith('models')
    expect(openOnboarding).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
