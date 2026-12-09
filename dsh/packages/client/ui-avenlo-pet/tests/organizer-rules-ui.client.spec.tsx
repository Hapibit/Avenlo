// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetOrganizePreviewItem, PetOrganizeUserRules } from '@deepseek-ai/dsh-avenlo-pet/types'
import { NS, zh } from '../src/client/locales.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { PetPage, type PetPageProps, type PetProactiveSettingsSummary } from '../src/client/PetPage.tsx'
import type { PetPageInjected } from '../src/client/types.ts'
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

function isPetPageInjected(value: unknown): value is PetPageInjected {
  if (value === null || typeof value !== 'object') return false
  const hooks: unknown = Reflect.get(value, 'hooks')
  return typeof Reflect.get(value, 'selectPet') === 'function' && hooks !== null && typeof hooks === 'object'
}

function pageFixture(overrides?: Partial<PetPageProps>, initialRules?: PetOrganizeUserRules) {
  const view = petFixture()
  if (initialRules !== undefined) {
    view.profile.desktopInteraction = {
      desktopWatchEnabled: false,
      warehouseDir: 'D:\\Warehouse',
      organizeRules: initialRules,
    }
  }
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

describe('PetOrganizerRulesSection rules editor & dry-run preview UI', () => {
  it('adds/removes exclusion patterns, extension overrides, keyword rules and saves via setProactiveSettings', async () => {
    const setProactiveSettings = vi.fn<NonNullable<PetPageProps['setProactiveSettings']>>(
      async (req): Promise<PetProactiveSettingsSummary> => ({
        ok: true,
        enabled: true,
        vibePreset: 'normal-buddy',
        ambientSightEnabled: false,
        voiceEnabled: true,
        voiceHotkey: 'Alt+Space',
        desktopWatchEnabled: false,
        warehouseDir: 'D:\\Warehouse',
        ...(req.organizeRules === undefined ? {} : { organizeRules: req.organizeRules }),
        edgePeekEnabled: false,
        windowSupervisorEnabled: false,
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 0,
        dailyMaxTokens: 0,
      }),
    )

    const { props } = pageFixture({ setProactiveSettings })
    render(<PetPage {...props} />)

    const rulesSection = document.querySelector('[data-pet-organizer-rules]') as HTMLElement
    expect(rulesSection).not.toBeNull()

    const saveButton = within(rulesSection).getByRole('button', { name: zh.organizerRulesSave }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)

    // 1. Add two exclusion patterns, then remove one
    const excludeInput = within(rulesSection).getByPlaceholderText(zh.organizerExcludePlaceholder)
    const addButtons = within(rulesSection).getAllByRole('button', { name: zh.organizerRuleAdd })
    const excludeAddBtn = addButtons[0]!
    const extAddBtn = addButtons[1]!
    const kwAddBtn = addButtons[2]!

    fireEvent.change(excludeInput, { target: { value: '*.lnk' } })
    fireEvent.click(excludeAddBtn)
    fireEvent.change(excludeInput, { target: { value: 'temp-*' } })
    fireEvent.click(excludeAddBtn)

    expect(within(rulesSection).getByText('*.lnk')).toBeTruthy()
    expect(within(rulesSection).getByText('temp-*')).toBeTruthy()

    // Duplicate exclusion pattern shows validation alert
    fireEvent.change(excludeInput, { target: { value: '*.LNK' } })
    fireEvent.click(excludeAddBtn)
    expect(within(rulesSection).getByRole('alert').textContent).toContain(zh.organizerValidationPatternDuplicate)

    // Remove temp-*
    fireEvent.click(within(rulesSection).getByRole('button', { name: translate('organizerRemoveRuleAria', { item: 'temp-*' }) }))
    expect(within(rulesSection).queryByText('temp-*')).toBeNull()

    // 2. Add extension override (.psd -> 设计素材)
    const extInput = within(rulesSection).getByPlaceholderText(zh.organizerExtPlaceholder)
    const categoryInputs = within(rulesSection).getAllByPlaceholderText(zh.organizerCategoryPlaceholder)
    fireEvent.change(extInput, { target: { value: 'psd' } })
    fireEvent.change(categoryInputs[0]!, { target: { value: '设计素材' } })
    fireEvent.click(extAddBtn)
    expect(within(rulesSection).getByText('.psd → 设计素材')).toBeTruthy()

    // 3. Add keyword rule (发票 -> 财务票据)
    const kwInput = within(rulesSection).getByPlaceholderText(zh.organizerKeywordPlaceholder)
    fireEvent.change(kwInput, { target: { value: '发票' } })
    fireEvent.change(categoryInputs[1]!, { target: { value: '财务票据' } })
    fireEvent.click(kwAddBtn)
    expect(within(rulesSection).getByText('发票 → 财务票据')).toBeTruthy()

    // 4. Save rules -> invokes setProactiveSettings and displays saved status
    expect(saveButton.disabled).toBe(false)
    await act(async () => { fireEvent.click(saveButton) })

    await waitFor(() => {
      expect(setProactiveSettings).toHaveBeenCalledWith(
        {
          petId: 'avenlo-pet',
          organizeRules: {
            excludePatterns: ['*.lnk'],
            extensionOverrides: { '.psd': '设计素材' },
            keywordOverrides: [{ keyword: '发票', category: '财务票据' }],
          },
        },
        expect.any(AbortSignal),
      )
      expect(within(rulesSection).getByRole('status').textContent).toContain(zh.organizerRulesSaved)
    })

    // Saved rules remain displayed after draft resets
    expect(within(rulesSection).getByText('*.lnk')).toBeTruthy()
    expect(within(rulesSection).getByText('.psd → 设计素材')).toBeTruthy()
    expect(within(rulesSection).getByText('发票 → 财务票据')).toBeTruthy()
  })

  it('falls back to configure() when setProactiveSettings is omitted and surfaces save errors', async () => {
    const configure = vi.fn<PetPageProps['configure']>(async () => {
      throw new Error('disk locked')
    })
    const { props } = pageFixture({ configure })
    render(<PetPage {...props} />)

    const rulesSection = document.querySelector('[data-pet-organizer-rules]') as HTMLElement
    const excludeInput = within(rulesSection).getByPlaceholderText(zh.organizerExcludePlaceholder)
    const excludeAddBtn = within(rulesSection).getAllByRole('button', { name: zh.organizerRuleAdd })[0]!
    fireEvent.change(excludeInput, { target: { value: '*.ini' } })
    fireEvent.click(excludeAddBtn)

    const saveButton = within(rulesSection).getByRole('button', { name: zh.organizerRulesSave })
    await act(async () => { fireEvent.click(saveButton) })

    await waitFor(() => {
      expect(configure).toHaveBeenCalledTimes(1)
      const [updateArg] = configure.mock.calls[0] ?? []
      expect(updateArg?.profile?.desktopInteraction?.organizeRules).toEqual({
        excludePatterns: ['*.ini'],
        extensionOverrides: {},
        keywordOverrides: [],
      })
      const alert = within(rulesSection).getByRole('alert')
      expect(alert.textContent).toContain(zh.organizerRulesSaveFailed)
      expect(alert.textContent).toContain('disk locked')
    })
  })

  it('runs dry-run preview and renders both move and skip outcomes with localized reasons', async () => {
    const previewResults: readonly PetOrganizePreviewItem[] = [
      {
        action: 'move',
        sourcePath: '/tmp/poster.psd',
        targetCategory: '设计素材',
        plannedDestPath: 'D:\\Warehouse\\设计素材\\poster.psd',
        reason: '匹配自定义扩展名规则（.psd），归入「设计素材」',
        matchedCustomRule: true,
      },
      {
        action: 'skip',
        sourcePath: '/tmp/App.lnk',
        reason: 'excluded-by-rule',
        detail: '已匹配排除白名单规则「*.lnk」',
      },
      {
        action: 'skip',
        sourcePath: '/tmp/.env',
        reason: 'restricted',
        detail: '安全策略拦截敏感凭据、密钥或系统文件',
      },
    ]

    const previewOrganizeFiles = vi.fn<NonNullable<PetPageProps['previewOrganizeFiles']>>(
      async () => previewResults,
    )

    const { props } = pageFixture(
      { previewOrganizeFiles },
      {
        excludePatterns: ['*.lnk'],
        extensionOverrides: { '.psd': '设计素材' },
        keywordOverrides: [],
      },
    )
    render(<PetPage {...props} />)

    const previewPanel = document.querySelector('[data-pet-organizer-preview]') as HTMLElement
    expect(previewPanel).not.toBeNull()

    const pathsTextarea = within(previewPanel).getByPlaceholderText(zh.organizerPreviewPathsPlaceholder)
    const previewButton = within(previewPanel).getByRole('button', { name: zh.organizerPreviewRun }) as HTMLButtonElement
    expect(previewButton.disabled).toBe(true)

    fireEvent.change(pathsTextarea, {
      target: { value: '/tmp/poster.psd\n\n/tmp/App.lnk\n/tmp/.env' },
    })
    expect(previewButton.disabled).toBe(false)

    await act(async () => { fireEvent.click(previewButton) })

    await waitFor(() => {
      expect(previewOrganizeFiles).toHaveBeenCalledWith(
        {
          petId: 'avenlo-pet',
          paths: ['/tmp/poster.psd', '/tmp/App.lnk', '/tmp/.env'],
          warehouseDir: 'D:\\Warehouse',
          rules: {
            excludePatterns: ['*.lnk'],
            extensionOverrides: { '.psd': '设计素材' },
            keywordOverrides: [],
          },
        },
        expect.any(AbortSignal),
      )
    })

    const moveItem = previewPanel.querySelector('[data-preview-action="move"]') as HTMLElement
    const skipItems = previewPanel.querySelectorAll('[data-preview-action="skip"]')
    expect(moveItem).not.toBeNull()
    expect(skipItems).toHaveLength(2)

    expect(moveItem.textContent).toContain(zh.organizerPreviewActionMove)
    expect(moveItem.textContent).toContain(zh.organizerPreviewCustomRuleBadge)
    expect(moveItem.textContent).toContain('设计素材')
    expect(moveItem.textContent).toContain('D:\\Warehouse\\设计素材\\poster.psd')

    expect(skipItems[0]?.textContent).toContain(zh.organizerPreviewActionSkip)
    expect(skipItems[0]?.textContent).toContain(zh.organizerSkipReasonExcluded)
    expect(skipItems[0]?.textContent).toContain('/tmp/App.lnk')

    expect(skipItems[1]?.textContent).toContain(zh.organizerPreviewActionSkip)
    expect(skipItems[1]?.textContent).toContain(zh.organizerSkipReasonRestricted)
    expect(skipItems[1]?.textContent).toContain('/tmp/.env')
  })

  it('wires previewOrganizeFiles and organizeRules snapshot sync through mountPetUi', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
    const initial = petFixture()
    const previewOrganizeFiles = vi.fn(async () => ({
      ok: true as const,
      value: [{
        action: 'skip' as const,
        sourcePath: '/tmp/App.lnk',
        reason: 'excluded-by-rule' as const,
        detail: '已匹配排除白名单规则「*.lnk」',
      }],
    }))
    const setProactiveSettings = vi.fn(async (req: { organizeRules?: PetOrganizeUserRules }) => ({
      ok: true as const,
      value: {
        ok: true,
        enabled: true,
        vibePreset: 'normal-buddy' as const,
        ambientSightEnabled: false,
        voiceEnabled: true,
        voiceHotkey: 'Alt+Space',
        desktopWatchEnabled: false,
        warehouseDir: '',
        ...(req.organizeRules === undefined ? {} : { organizeRules: req.organizeRules }),
        edgePeekEnabled: false,
        windowSupervisorEnabled: false,
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 0,
        dailyMaxTokens: 0,
      },
    }))
    const owner = {
      configure: vi.fn(async () => ({ ok: true as const, value: initial })),
      watch: vi.fn((signal: AbortSignal) => (async function* () {
        yield initial
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()),
      importAppearance: vi.fn(),
      play: vi.fn(),
      stop: vi.fn(),
      setProactiveSettings,
      previewOrganizeFiles,
    }
    ctx.provide('remote.avenloPet', owner as never)
    ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } as never)
    ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
    ctx.provide('uiWorkspace', { openSession: vi.fn() } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class Resources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new Resources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        main: { kind: 'keyed', scope: 'root' },
        'sidebar.panellist': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin({
        inject: [...inject],
        apply: c => mountPetUi(c, [{ package: '@deepseek-ai/dsh-avenlo-pet', descriptors: [] }]),
      })
      await fiber
      for (let i = 0; i < 20; i += 1) await Promise.resolve()

      const entry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
      const injected: unknown = Reflect.apply(entry!.inject!, undefined, [])
      if (!isPetPageInjected(injected)) throw new Error('missing pet page injection')
      expect(typeof injected.previewOrganizeFiles).toBe('function')

      const sig = new AbortController().signal
      const preview = await injected.previewOrganizeFiles!({
        petId: 'avenlo-pet',
        paths: ['/tmp/App.lnk'],
        rules: { excludePatterns: ['*.lnk'] },
      }, sig)
      expect(preview).toHaveLength(1)
      expect(preview[0]).toMatchObject({ action: 'skip', reason: 'excluded-by-rule' })

      await injected.setProactiveSettings!({
        petId: 'avenlo-pet',
        organizeRules: { excludePatterns: ['*.lnk'], extensionOverrides: { '.psd': '设计素材' } },
      }, sig)
      expect(injected.hooks.petView.getSnapshot()?.profile.desktopInteraction?.organizeRules).toEqual({
        excludePatterns: ['*.lnk'],
        extensionOverrides: { '.psd': '设计素材' },
      })

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
