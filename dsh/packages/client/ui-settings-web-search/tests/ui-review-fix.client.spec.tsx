// @vitest-environment jsdom
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFieldState, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSearchCard, type WebSearchCardProps } from '../src/client/WebSearchCard.tsx'
import type { WebSearchCardState } from '../src/client/web-search-card-controller.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const settled: SettingsFormShell = { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }

function field(text: string): SettingsFieldState {
  return { text, overridden: false, invalid: false }
}

function disabledSearchState(): WebSearchCardState {
  return {
    ...settled,
    selectionBlocked: false,
    providersFailed: false,
    providersRetrying: false,
    search: { selected: '', options: [], kind: 'none', auto: true },
    fetch: { selected: 'http', options: [{ id: 'http', missing: false }], kind: 'local', auto: false },
    count: field('10'),
    searchBilling: undefined,
    fetchBilling: undefined,
    messagesBaseURL: field(''),
    maxUses: field('5'),
    legacyKey: undefined,
  }
}

describe('WebSearchCard disabled providers UI review fix', () => {
  it('shows unavailable state instead of misleading searchAutoHint when all search providers are disabled', () => {
    const store = createSnapshotStore<WebSearchCardState>(disabledSearchState())
    const t = ((key: keyof typeof zh) => zh[key]) as WebSearchCardProps['t']
    const props = {
      edit: vi.fn(),
      resetField: vi.fn(),
      selectProvider: vi.fn(),
      selectBilling: vi.fn(),
      retryProviders: vi.fn(),
      save: vi.fn(),
      discard: vi.fn(),
      view: 'page' as const,
      t,
      resolveText: (text: string | { en: string; [k: string]: string }) => (typeof text === 'string' ? text : text.zh ?? text.en),
      useWebSearchCard: bindSnapshotSelector(store),
    } as WebSearchCardProps

    render(<WebSearchCard {...props} />)

    const searchRegion = within(screen.getByRole('region', { name: zh.searchSection }))
    expect(searchRegion.queryByText(zh.searchAutoHint)).toBeNull()
    expect(searchRegion.getByText((zh as Record<string, string>).searchUnavailableHint!)).toBeTruthy()
    const trigger = searchRegion.getByRole<HTMLButtonElement>('button')
    expect(trigger.textContent).toBe((zh as Record<string, string>).searchUnavailable)
    expect(trigger.disabled).toBe(true)
  })

  it('provides searchUnavailable and searchUnavailableHint in all 8 locales', () => {
    const bundles = [en, zh, ja, es, fr, de, ru, pt] as Array<Record<string, string>>
    for (const bundle of bundles) {
      expect(bundle.searchUnavailable).toBeTruthy()
      expect(bundle.searchUnavailableHint).toBeTruthy()
    }
  })
})
