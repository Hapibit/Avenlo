// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, zh } from '../src/client/locales.ts'
import { PetPage, type PetPageProps, type PetProactiveSettingsSummary } from '../src/client/PetPage.tsx'
import { prefillComposerFromExplainDraft } from '../src/client/desktop-bridge-speech.ts'
import { petFixture } from './fixture.client.ts'
import { createTestPetPageProps } from './test-pet-page-props.client.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function pageFixture(overrides?: Partial<PetPageProps>) {
  const view = petFixture()
  const props = createTestPetPageProps(view, { t: translate, ...overrides })
  return { view, props }
}

describe('PetProactiveSection desktop interaction & organizer warehouse settings UI', () => {
  it('renders defaults (desktopWatch=false, warehouseDir placeholder, edgePeek=false, windowSupervisor=false) and saves updates', async () => {
    const syncEvents: Array<Record<string, unknown>> = []
    const onSync = (event: Event) => {
      syncEvents.push((event as CustomEvent<Record<string, unknown>>).detail)
    }
    window.addEventListener('avenlo:proactive-settings-sync', onSync)

    const setProactiveSettings = vi.fn<NonNullable<PetPageProps['setProactiveSettings']>>(
      async (req): Promise<PetProactiveSettingsSummary> => ({
        ok: true,
        enabled: true,
        vibePreset: 'normal-buddy',
        ambientSightEnabled: false,
        voiceEnabled: true,
        voiceHotkey: 'Alt+Space',
        desktopWatchEnabled: req.desktopWatchEnabled ?? false,
        warehouseDir: req.warehouseDir ?? '',
        edgePeekEnabled: req.edgePeekEnabled ?? false,
        windowSupervisorEnabled: req.windowSupervisorEnabled ?? false,
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 0,
        dailyMaxTokens: 0,
      }),
    )

    try {
      const { props } = pageFixture({ setProactiveSettings })
      render(<PetPage {...props} />)

      const desktopWatchSwitch = screen.getByRole('switch', { name: zh.desktopWatchEnabled }) as HTMLButtonElement
      const warehouseInput = screen.getByPlaceholderText('默认：文档\\Avenlo大肥鱼仓库') as HTMLInputElement
      const edgePeekSwitch = screen.getByRole('switch', { name: zh.edgePeekEnabled }) as HTMLButtonElement
      const supervisorSwitch = screen.getByRole('switch', { name: zh.windowSupervisorEnabled }) as HTMLButtonElement

      expect(desktopWatchSwitch.getAttribute('aria-checked')).toBe('false')
      expect(warehouseInput.value).toBe('')
      expect(edgePeekSwitch.getAttribute('aria-checked')).toBe('false')
      expect(supervisorSwitch.getAttribute('aria-checked')).toBe('false')

      await act(async () => { fireEvent.click(desktopWatchSwitch) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', desktopWatchEnabled: true },
          expect.any(AbortSignal),
        )
        expect(desktopWatchSwitch.getAttribute('aria-checked')).toBe('true')
      })

      await act(async () => { fireEvent.click(edgePeekSwitch) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', edgePeekEnabled: true },
          expect.any(AbortSignal),
        )
        expect(edgePeekSwitch.getAttribute('aria-checked')).toBe('true')
      })

      await act(async () => { fireEvent.click(supervisorSwitch) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', windowSupervisorEnabled: true },
          expect.any(AbortSignal),
        )
        expect(supervisorSwitch.getAttribute('aria-checked')).toBe('true')
      })

      await act(async () => {
        fireEvent.change(warehouseInput, { target: { value: 'D:\\MyWarehouse' } })
        fireEvent.blur(warehouseInput)
      })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', warehouseDir: 'D:\\MyWarehouse' },
          expect.any(AbortSignal),
        )
        expect(warehouseInput.value).toBe('D:\\MyWarehouse')
      })

      expect(syncEvents).toContainEqual(expect.objectContaining({ desktopWatchEnabled: true }))
      expect(syncEvents).toContainEqual(expect.objectContaining({ edgePeekEnabled: true }))
      expect(syncEvents).toContainEqual(expect.objectContaining({ windowSupervisorEnabled: true }))
      expect(syncEvents).toContainEqual(expect.objectContaining({ warehouseDir: 'D:\\MyWarehouse' }))
    } finally {
      window.removeEventListener('avenlo:proactive-settings-sync', onSync)
    }
  })

  it('disables desktop-only controls including ambientSightEnabled and voiceHotkey in web carrier mode', async () => {
    const setProactiveSettings = vi.fn<NonNullable<PetPageProps['setProactiveSettings']>>(async req => ({
      ok: true,
      enabled: true,
      vibePreset: 'normal-buddy' as const,
      ambientSightEnabled: req.ambientSightEnabled ?? false,
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
      desktopWatchEnabled: false,
      warehouseDir: '',
      edgePeekEnabled: false,
      windowSupervisorEnabled: false,
      dailyTurnsUsed: 0,
      dailyTokensUsed: 0,
      dailyMaxTurns: 99,
      dailyMaxTokens: 10000,
    }))

    const { props } = pageFixture({ setProactiveSettings })
    props.isWebCarrier = true
    render(<PetPage {...props} />)

    // Web carrier summarizes desktop-only capabilities in a single flat section without <details>
    const desktopOnlyNodes = [...document.querySelectorAll<HTMLElement>('[data-pet-desktop-only="true"]')]
    expect(desktopOnlyNodes).toHaveLength(1)
    expect(desktopOnlyNodes[0]?.tagName).toBe('SECTION')
    expect(screen.getAllByText(zh.webDesktopOnlyBadge)).toHaveLength(1)
    expect(screen.getByText(zh.webDesktopOnlySummaryTitle)).toBeTruthy()
    expect(screen.getByText(zh.webDesktopOnlySummaryBody)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.voiceHotkeyLabel })).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.ambientSightEnabled })).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.desktopWatchEnabled })).toBeNull()
    expect(screen.queryByPlaceholderText('默认：文档\\Avenlo大肥鱼仓库')).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.edgePeekEnabled })).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.windowSupervisorEnabled })).toBeNull()
    expect(setProactiveSettings).not.toHaveBeenCalled()

    // Fallback prefillComposerFromExplainDraft MUST NOT clobber a Lexical composer input's raw DOM textContent
    const card = document.createElement('div')
    card.setAttribute('data-composer-card', '')
    const lexicalRoot = document.createElement('div')
    lexicalRoot.setAttribute('contenteditable', 'true')
    lexicalRoot.setAttribute('data-composer-input', '')
    card.appendChild(lexicalRoot)
    document.body.appendChild(card)
    try {
      prefillComposerFromExplainDraft(undefined, '不应裸写进 Lexical 节点')
      expect(lexicalRoot.textContent).toBe('')
    } finally {
      card.remove()
    }
  })

  it('renders sticky save bar in both clean and dirty states without relying on class names', () => {
    const { props } = pageFixture({ isWebCarrier: true })
    render(<PetPage {...props} />)

    const cleanBar = screen.getByRole('region', { name: zh.save })
    expect(cleanBar.hasAttribute('data-pet-save-bar')).toBe(true)
    expect(cleanBar.hasAttribute('data-dirty')).toBe(false)
    expect(screen.getByRole('button', { name: zh.save })).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.discardChanges })).toBeNull()

    const nameInput = screen.getByRole('textbox', { name: zh.petName })
    fireEvent.change(nameInput, { target: { value: '新名字' } })

    const dirtyBar = screen.getByRole('region', { name: zh.unsavedChangesTitle })
    expect(dirtyBar).toBe(cleanBar)
    expect(dirtyBar.getAttribute('data-dirty')).toBe('true')
    expect(screen.getByRole('button', { name: zh.discardChanges })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.save })).toBeTruthy()
  })

  it('keeps clickSound editable while collapsing desktop-only settings into one summary in web carrier mode', () => {
    const { props } = pageFixture({ desktopAvailable: true, isWebCarrier: true })
    render(<PetPage {...props} />)

    const clickSound = screen.getByRole('switch', { name: zh.clickSound }) as HTMLButtonElement
    expect(clickSound.disabled).toBe(false)
    expect(clickSound.closest('[data-pet-desktop-only="true"]')).toBeNull()

    expect(screen.queryByRole('switch', { name: zh.systemNotify })).toBeNull()
    expect(screen.queryByRole('switch', { name: zh.lockScreen })).toBeNull()
    expect(document.querySelectorAll('[data-pet-desktop-only="true"]')).toHaveLength(1)
    expect(document.querySelector('[data-pet-desktop-only="true"]')?.querySelectorAll('details')).toHaveLength(0)
  })
})
