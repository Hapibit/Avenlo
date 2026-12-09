// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { NS, zh } from '../src/client/locales.ts'
import { PetPage, type PetPageProps, type PetProactiveSettingsSummary } from '../src/client/PetPage.tsx'
import { prefillComposerFromExplainDraft } from '../src/client/desktop-bridge-speech.ts'
import { petFixture } from './fixture.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function unusedGlobalSource(): never {
  throw new Error('PetPage does not read this global runtime source')
}

function pageFixture(overrides?: Partial<PetPageProps>) {
  const view = petFixture()
  const props: PetPageProps = {
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(async () => view),
    usePanelInfo: unusedGlobalSource,
    useRemoteAccess: unusedGlobalSource,
    useSessions: unusedGlobalSource,
    useSessionStatus: unusedGlobalSource,
    useSessionRetainInfo: unusedGlobalSource,
    useSessionAccess: unusedGlobalSource,
    useWorkspaces: unusedGlobalSource,
    useWorkspaceAccess: unusedGlobalSource,
    useResource: unusedGlobalSource,
    close: vi.fn(),
    usePetView: select => select(view),
    useDesktopError: select => select(false),
    useStartupGreetingStatus: select => select({}),
    previewStartupGreeting: vi.fn(async () => {}),
    usePetCollection: select => select(undefined),
    useCollectionStatus: select => select('legacy'),
    useSelectedPet: select => select(undefined),
    selectPet: vi.fn(),
    retryCollection: vi.fn(),
    addPet: vi.fn(async () => ({ petId: 'pet-new' })),
    removePet: vi.fn(async () => {}),
    configurePet: vi.fn(async () => view),
    importPetAppearance: vi.fn(async () => view),
    playPet: vi.fn(),
    stopPet: vi.fn(async () => null),
    t: translate,
    configure: vi.fn(async () => view),
    importAppearance: vi.fn(async () => view),
    play: vi.fn(),
    stop: vi.fn(async () => null),
    ...overrides,
  }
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

      const desktopWatchBox = screen.getByRole('checkbox', { name: zh.desktopWatchEnabled }) as HTMLInputElement
      const warehouseInput = screen.getByPlaceholderText('默认：文档\\Avenlo大肥鱼仓库') as HTMLInputElement
      const edgePeekBox = screen.getByRole('checkbox', { name: zh.edgePeekEnabled }) as HTMLInputElement
      const supervisorBox = screen.getByRole('checkbox', { name: zh.windowSupervisorEnabled }) as HTMLInputElement

      expect(desktopWatchBox.checked).toBe(false)
      expect(warehouseInput.value).toBe('')
      expect(edgePeekBox.checked).toBe(false)
      expect(supervisorBox.checked).toBe(false)

      await act(async () => { fireEvent.click(desktopWatchBox) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', desktopWatchEnabled: true },
          expect.any(AbortSignal),
        )
        expect(desktopWatchBox.checked).toBe(true)
      })

      await act(async () => { fireEvent.click(edgePeekBox) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', edgePeekEnabled: true },
          expect.any(AbortSignal),
        )
        expect(edgePeekBox.checked).toBe(true)
      })

      await act(async () => { fireEvent.click(supervisorBox) })
      await waitFor(() => {
        expect(setProactiveSettings).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', windowSupervisorEnabled: true },
          expect.any(AbortSignal),
        )
        expect(supervisorBox.checked).toBe(true)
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

  it('exposes opt-in L0 ambientSightEnabled toggle and labels voiceHotkey as desktop-only in web carrier mode', async () => {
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

    // Desktop-only sections start collapsed in Web carrier mode for denoising and carry desktop-only badges
    const desktopOnlyNodes = [...document.querySelectorAll<HTMLDetailsElement>('details[data-pet-desktop-only="true"]')]
    expect(desktopOnlyNodes.length).toBeGreaterThanOrEqual(2)
    expect(desktopOnlyNodes.every(el => el.open === false)).toBe(true)
    expect(screen.getAllByText(zh.webDesktopOnlyBadge).length).toBeGreaterThanOrEqual(2)

    // Expanding the desktop interaction disclosure reveals the lightweight desktop sensing toggle
    const desktopInteractionSummary = screen.getByText(zh.desktopInteractionTitle).closest('summary')!
    fireEvent.click(desktopInteractionSummary)
    const ambientBox = screen.getByRole('checkbox', { name: zh.ambientSightEnabled }) as HTMLInputElement
    expect(ambientBox.checked).toBe(false)

    await act(async () => { fireEvent.click(ambientBox) })
    await waitFor(() => {
      expect(setProactiveSettings).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', ambientSightEnabled: true },
        expect.any(AbortSignal),
      )
      expect(ambientBox.checked).toBe(true)
    })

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
})
