// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, responsiveHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { AgentPresetSeat, type AgentPresetSeatProps } from '../src/client/AgentPresetSeat.tsx'
import { PresetPicker } from '../src/client/PresetPicker.tsx'
import type { AgentPresetSeatState } from '../src/client/seat-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const translations: ReadonlyMap<string, string> = new Map(Object.entries(en))

const translate: TranslateNS<'settings.agentPreset'> = (key, params) => {
  const template = translations.get(key) ?? key
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

const MANY_PRESETS: AgentPresetSeatState = {
  current: 'standard',
  options: [
    { id: 'standard' },
    { id: 'chat' },
    { id: 'ptc' },
    { id: 'minimal' },
    { id: 'cordis' },
    { id: 'custom-1', name: 'Custom One', description: 'First custom preset' },
    { id: 'custom-2', name: 'Custom Two', description: 'Second custom preset' },
  ],
  busy: false,
  error: null,
  introduce: false,
}

describe('F2-2 V-01: AgentPresetSeat hero menu caps visible rows', () => {
  it('sets --dsh-menu-visible-rows to 4 on the hero preset menu so it stays below the trigger instead of flipping over the Hero title', () => {
    const store = createSnapshotStore<AgentPresetSeatState>(MANY_PRESETS)
    const developerTools = createSnapshotStore(true)
    const props = {
      load: vi.fn(() => Promise.resolve()),
      select: vi.fn(() => Promise.resolve(undefined)),
      dismissRefusal: vi.fn(),
      introduced: vi.fn(),
      ...responsiveHooks({}),
      sessionId: undefined,
      useDeveloperTools: bindSnapshotSelector(developerTools),
      useAgentPresetSeat: bindSnapshotSelector(store),
      useSessionRetainInfo: <Selected,>(selector: (value: undefined) => Selected) => selector(undefined),
      t: translate,
    } as AgentPresetSeatProps

    render(<AgentPresetSeat {...props} />)
    fireEvent.click(screen.getByRole('button'))

    const menu = screen.getByRole('menu')
    expect(menu.style.getPropertyValue('--dsh-menu-visible-rows')).toBe('4')
    expect(menu.className).toContain('menuList')
    expect(screen.getAllByRole('menuitem')).toHaveLength(MANY_PRESETS.options.length)
  })

  it('leaves --dsh-menu-visible-rows unset on PresetPicker when maxVisibleRows is omitted', () => {
    render(
      <PresetPicker
        state={MANY_PRESETS}
        developerTools
        select={vi.fn(() => Promise.resolve(undefined))}
        dismissRefusal={vi.fn()}
        hint="hint"
        classes={{ trigger: 't', icon: 'i', label: 'l', chevron: 'c' }}
        label="Standard"
        t={translate}
      />,
    )
    fireEvent.click(screen.getByRole('button'))

    const menu = screen.getByRole('menu')
    expect(menu.style.getPropertyValue('--dsh-menu-visible-rows')).toBe('')
  })
})
