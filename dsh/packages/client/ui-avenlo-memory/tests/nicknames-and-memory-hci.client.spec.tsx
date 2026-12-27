// @vitest-environment jsdom
import { act, cleanup as cleanupDom, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompanionStyle, PersonaRecord, PersonaUpdate } from '@deepseek-ai/dsh-avenlo-companion/types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionCapsuleDeck, CompanionCapsuleTrigger } from '../src/client/CompanionCapsule.tsx'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { MemoryToolChip } from '../src/client/MemoryToolChip.tsx'
import { parseCompanionPersonaCard, serializeCompanionPersonaCard } from '../src/client/companion-card.ts'
import { NS, zh } from '../src/client/locales.ts'
import type { CompanionEditDrafts, CompanionPageView } from '../src/client/types.ts'

afterEach(() => {
  cleanupDom()
})

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const t: TranslateNS<typeof NS> = (key, params) => {
  let text: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

const baseStyle: CompanionStyle = {
  length: 'short',
  sass: 1,
  playfulness: 50,
  proactivity: 50,
  cute: 1,
  action: 0,
  swearLevel: 'off',
  swearWords: [],
  filler: true,
  selfMock: true,
  custom: '',
}

const basePersona: PersonaRecord = {
  name: '大肥鱼',
  description: '桌面搭子',
  style: baseStyle,
  silent: false,
  growthEnabled: true,
  growth: [],
}

const baseCurrent: CompanionPageView['current'] = {
  persona: { name: basePersona.name, description: basePersona.description, style: baseStyle },
  silent: false,
  proactivity: 50,
  growthEnabled: true,
  growthPolicy: 'policy',
  growth: [],
  mood: { label: '平静', current: { energy: 0.5, warmth: 0.3, calm: 0.5 }, updatedAt: 1, reason: '', lastSource: null, simulated: true },
}

function HarnessCompanionSettings() {
  const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
  return (
    <CompanionSettings
      persona={basePersona}
      current={baseCurrent}
      t={t}
      ready
      actions={{ savePersona: vi.fn(), addGrowth: vi.fn() }}
      onCommitted={vi.fn()}
      drafts={drafts}
      setDrafts={setDrafts}
    />
  )
}

describe('Companion multi-nickname pool and Memory HCI upgrades', () => {
  it('supports grouped sub-sections, switch rows, adding/removing nicknames and card round-trip', () => {
    render(<HarnessCompanionSettings />)
    const expressionTab = screen.getByRole('tab', { name: zh.companionSectionExpression })
    const growthTab = screen.getByRole('tab', { name: zh.companionSectionGrowth })
    fireEvent.click(expressionTab)
    expect(expressionTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('switch', { name: zh.filler })).toBeTruthy()
    expect(screen.getByRole('switch', { name: zh.selfMock })).toBeTruthy()

    const input = screen.getByLabelText(zh.userAddressesTitle)
    fireEvent.change(input, { target: { value: '阿陈' } })
    fireEvent.click(screen.getByRole('button', { name: zh.userAddressesSceneLateNight }))
    fireEvent.click(screen.getByRole('button', { name: zh.userAddressesAdd }))

    expect(screen.getByText('阿陈')).toBeTruthy()
    expect(screen.getByText('1 / 8')).toBeTruthy()

    // Duplicate nickname rejected
    fireEvent.change(input, { target: { value: '阿陈' } })
    fireEvent.click(screen.getByRole('button', { name: zh.userAddressesAdd }))
    expect(screen.getByRole('alert').textContent).toContain(zh.userAddressesDuplicateHint)

    // Remove nickname cleanly
    fireEvent.click(screen.getByRole('button', { name: t('userAddressesRemoveAria', { name: '阿陈' }) }))
    expect(screen.queryByText('阿陈')).toBeNull()

    // Switch to Growth section cleanly
    fireEvent.click(growthTab)
    expect(growthTab.getAttribute('aria-selected')).toBe('true')

    // Portable persona card preserves userAddresses
    const json = serializeCompanionPersonaCard(
      { name: '大肥鱼', description: '桌面搭子' },
      { ...baseStyle, userAddresses: [{ name: '阿陈', scene: 'late_night' }] },
      { exportedAt: '2026-12-12T00:00:00.000Z' },
    )
    const parsed = parseCompanionPersonaCard(json)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.card.style.userAddresses).toEqual([{ name: '阿陈', scene: 'late_night' }])
    }
  })

  it('renders collapsed inline attribution for avenlo_memory_search with session mute, unmute round-trip, and edit jump', async () => {
    const muteFn = vi.fn(async () => {})
    const unmuteFn = vi.fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(undefined)
    const openFn = vi.fn()
    render(
      <MemoryToolChip
        phase="result"
        toolName="avenlo_memory_search"
        sessionId={'sess-1' as SessionId}
        t={t}
        undoMemoryWrite={vi.fn(async () => {})}
        muteMemoryForSession={muteFn}
        unmuteMemoryForSession={unmuteFn}
        openMemoryPanel={openFn}
        block={{
          content: [{
            type: 'text',
            text: JSON.stringify({
              records: [
                { id: 'mem-1', text: '[CODE_DRIFTED] 项目统一使用 pnpm' },
                { id: 'mem-2', text: '结论先行少铺垫' },
              ],
            }),
          }],
        }}
      />,
    )
    const summaryTrigger = screen.getByRole('button', { name: '已按 2 条记忆与习惯参考回答' })
    expect(summaryTrigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(summaryTrigger)
    expect(screen.getByText('项目统一使用 pnpm')).toBeTruthy()
    expect(screen.queryByText(/CODE_DRIFTED/u)).toBeNull()

    // Mute record -> displays muted status and in-place unmute button
    fireEvent.click(screen.getByRole('button', { name: t('memoryAttributionMuteAria', { text: '项目统一使用 pnpm' }) }))
    await waitFor(() => {
      expect(muteFn).toHaveBeenCalledWith('sess-1', 'mem-1', expect.any(AbortSignal))
      expect(screen.getByText(zh.memoryAttributionMuted)).toBeTruthy()
    })

    // First unmute failure preserves muted visual state and surfaces alert
    const unmuteBtn = screen.getByRole('button', { name: t('memoryAttributionUnmuteAria', { text: '项目统一使用 pnpm' }) })
    fireEvent.click(unmuteBtn)
    await waitFor(() => {
      expect(unmuteFn).toHaveBeenCalledWith('sess-1', 'mem-1', expect.any(AbortSignal))
      expect(screen.getByRole('alert').textContent).toBe(zh.memoryAttributionUnmuteFailed)
      expect(screen.getByText(zh.memoryAttributionMuted)).toBeTruthy()
    })

    // Retry unmute -> restores unmuted state and mute button reappears
    fireEvent.click(screen.getByRole('button', { name: t('memoryAttributionUnmuteAria', { text: '项目统一使用 pnpm' }) }))
    await waitFor(() => {
      expect(unmuteFn).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByText(zh.memoryAttributionMuted)).toBeNull()
      expect(screen.getByRole('button', { name: t('memoryAttributionMuteAria', { text: '项目统一使用 pnpm' }) })).toBeTruthy()
    })

    const editBtns = screen.getAllByRole('button', { name: zh.memoryAttributionOpenAria })
    expect(editBtns[0]).toBeTruthy()
    if (editBtns[0] !== undefined) fireEvent.click(editBtns[0])
    expect(openFn).toHaveBeenCalledWith('sess-1')
  })

  it('switches session memory lens immediately inside CompanionCapsuleDeck and shows quiet tag on trigger', async () => {
    const setLens = vi.fn(async () => {})
    const incognitoSnapshot = { silent: false, moodLabel: '平静', sessionLens: 'incognito' as const }
    render(
      <>
        <CompanionCapsuleTrigger
          t={t}
          open={false}
          companionName="大肥鱼"
          runtime={{ getLiveExpression: () => incognitoSnapshot }}
          onToggle={vi.fn()}
        />
        <CompanionCapsuleDeck
          t={t}
          sessionId={'sess-2' as SessionId}
          companionName="大肥鱼"
          runtime={{ setSessionLens: setLens }}
        />
      </>,
    )
    const trigger = screen.getByRole('button', { name: zh.trigger })
    expect(trigger.getAttribute('data-memory-lens')).toBe('incognito')
    expect(trigger.querySelector('[data-lens="incognito"]')?.textContent).toBe(zh.capsuleLensTagIncognito)
    fireEvent.click(screen.getByRole('button', { name: zh.capsuleMemoryLensWorkspace }))
    await waitFor(() => {
      expect(setLens).toHaveBeenCalledWith('sess-2', 'workspace', expect.any(AbortSignal))
    })
  })

  it('commits cross-section drafts atomically via floating bar, keeps tab names exact, and wires tryStyle save shortcut', async () => {
    const savePersona = vi.fn(async (update: PersonaUpdate) => ({
      ...basePersona,
      ...update,
      style: { ...basePersona.style, ...update.style },
    }))
    const tryStyle = vi.fn(async () => '结论先行，边界清楚。')
    function AtomicHarness() {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={basePersona}
          current={baseCurrent}
          t={t}
          ready
          trialSessionId={'sess-trial' as SessionId}
          actions={{ savePersona, addGrowth: vi.fn(), tryStyle }}
          onCommitted={vi.fn()}
          drafts={drafts}
          setDrafts={setDrafts}
        />
      )
    }

    render(<AtomicHarness />)
    expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()

    // Apply archetype -> both identity and expression become dirty
    const presets = screen.getByRole('group', { name: zh.archetypeSectionTitle })
    fireEvent.click(within(presets).getByRole('button', { name: new RegExp(zh.archetypeArchitectName) }))

    // L2 underline tab accessible names remain exact while showing aria-hidden dirty dots
    const identityTab = screen.getByRole('tab', { name: zh.companionSectionIdentity })
    const expressionTab = screen.getByRole('tab', { name: zh.companionSectionExpression })
    expect(identityTab.querySelector('[data-tab-dirty="true"]')).not.toBeNull()
    expect(expressionTab.querySelector('[data-tab-dirty="true"]')).not.toBeNull()

    // Floating bar surfaces combined pending state and cross-section jump
    const floatingBar = screen.getByRole('region', { name: zh.floatingSaveBarAria })
    expect(within(floatingBar).getByText(zh.floatingUnsavedBoth)).toBeTruthy()
    fireEvent.click(within(floatingBar).getByRole('button', { name: zh.floatingJumpExpression }))
    expect(expressionTab.getAttribute('aria-selected')).toBe('true')

    // tryStyle explains both dirty sections and exposes direct Save Now shortcut
    expect(screen.getByText(zh.trialSaveBothHint)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.trialSaveNowAction }))

    // Combined confirmation modal shows both identity and style preview groups
    const dialog = screen.getByRole('dialog', { name: zh.confirmPersona })
    expect(within(dialog).getAllByText(zh.confirmAllIdentityTitle).length).toBeGreaterThanOrEqual(2)
    expect(within(dialog).getAllByText(zh.confirmAllStyleTitle).length).toBeGreaterThanOrEqual(2)

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: zh.confirmSave }))
    })

    // Single atomic savePersona call clears both drafts and dismisses floating bar
    expect(savePersona).toHaveBeenCalledTimes(1)
    const call = savePersona.mock.calls[0]
    expect(call?.[0].name).toBe('冷静架构师')
    expect(call?.[0].style?.playfulness).toBe(12)
    expect(call?.[0].style?.proactivity).toBe(30)
    expect(screen.queryByRole('region', { name: zh.floatingSaveBarAria })).toBeNull()
    expect(identityTab.querySelector('[data-tab-dirty="true"]')).toBeNull()
    expect(expressionTab.querySelector('[data-tab-dirty="true"]')).toBeNull()
  })

  it('updates live tone preview immediately, tracks directional section slides, and shows brief saved pill without status role clash', async () => {
    const savePersona = vi.fn(async (update: PersonaUpdate) => ({
      ...basePersona,
      ...update,
      style: { ...basePersona.style, ...update.style },
    }))
    function MotionHarness() {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={basePersona}
          current={baseCurrent}
          t={t}
          ready
          actions={{ savePersona, addGrowth: vi.fn() }}
          onCommitted={vi.fn()}
          drafts={drafts}
          setDrafts={setDrafts}
        />
      )
    }

    const view = render(<MotionHarness />)
    const identityTab = screen.getByRole('tab', { name: zh.companionSectionIdentity })
    const expressionTab = screen.getByRole('tab', { name: zh.companionSectionExpression })
    const growthTab = screen.getByRole('tab', { name: zh.companionSectionGrowth })

    // Initial mount has no side-slide; forward and backward switches track direction
    const identityPanel = view.container.querySelector('[id$="-identity-panel"]')
    const expressionPanel = view.container.querySelector('[id$="-expression-panel"]')
    const growthPanel = view.container.querySelector('[id$="-growth-panel"]')
    expect(identityPanel?.getAttribute('data-nav-dir')).toBe('none')

    fireEvent.click(expressionTab)
    expect(expressionPanel?.getAttribute('data-nav-dir')).toBe('forward')

    fireEvent.click(growthTab)
    expect(growthPanel?.getAttribute('data-nav-dir')).toBe('forward')

    fireEvent.click(expressionTab)
    expect(expressionPanel?.getAttribute('data-nav-dir')).toBe('backward')

    // Live reactive preview card has no role="status" and updates instantly on slider & nickname changes
    const previewCard = view.container.querySelector<HTMLElement>('[data-avenlo-live-preview]')
    expect(previewCard).not.toBeNull()
    expect(previewCard?.getAttribute('role')).toBeNull()
    const beforeText = previewCard?.textContent ?? ''

    fireEvent.change(screen.getByRole('slider', { name: zh.sass }), { target: { value: '90' } })
    fireEvent.change(screen.getByRole('slider', { name: zh.proactivity }), { target: { value: '88' } })
    fireEvent.change(screen.getByLabelText(zh.userAddressesTitle), { target: { value: '阿陈' } })
    fireEvent.click(screen.getByRole('button', { name: zh.userAddressesAdd }))

    const afterText = previewCard?.textContent ?? ''
    expect(afterText).not.toBe(beforeText)
    expect(afterText).toContain('阿陈')

    // Dynamic Island dock shows live change count badge and morphs to aria-hidden saved pill on commit
    const floatingBar = screen.getByRole('region', { name: zh.floatingSaveBarAria })
    const countBadge = floatingBar.querySelector('[data-avenlo-dirty-count]')
    expect(countBadge?.textContent).toBe(t('floatingChangeCount', { count: 3 }))

    fireEvent.click(within(floatingBar).getByRole('button', { name: zh.floatingSaveAll }))
    const dialog = screen.getByRole('dialog', { name: zh.confirmPersona })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: zh.confirmSave }))
    })

    const savedPill = view.container.querySelector<HTMLElement>('[data-avenlo-floating-saved-pill]')
    expect(savedPill).not.toBeNull()
    expect(savedPill?.getAttribute('aria-hidden')).toBe('true')
    expect(savedPill?.getAttribute('role')).toBeNull()

    // Resuming edits clears the saved pill immediately
    fireEvent.click(identityTab)
    expect(identityPanel?.getAttribute('data-nav-dir')).toBe('backward')
    fireEvent.change(screen.getByRole('textbox', { name: zh.personaName }), { target: { value: '小肥鱼' } })
    expect(view.container.querySelector('[data-avenlo-floating-saved-pill]')).toBeNull()
  })
})
