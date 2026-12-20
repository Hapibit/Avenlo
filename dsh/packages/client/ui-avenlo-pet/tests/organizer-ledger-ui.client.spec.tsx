// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetOrganizedEntry } from '@deepseek-ai/dsh-avenlo-pet/types'
import { NS, zh } from '../src/client/locales.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import type { PetListOrganizedEntriesRequest, PetPageInjected } from '../src/client/types.ts'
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

function ledgerTrigger(row: HTMLElement): HTMLElement {
  return within(row).getByRole('button', { name: translate('organizerLedgerMoreLabel', { fileName: '差旅发票.pdf' }) })
}

function selectAction(row: HTMLElement, name: string): void {
  fireEvent.click(ledgerTrigger(row))
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

function sampleEntries(): readonly PetOrganizedEntry[] {
  return [
    {
      entryId: 'org-1',
      petId: 'avenlo-pet',
      sourcePath: 'D:\\Desktop\\Work\\2026\\差旅发票.pdf',
      targetPath: 'D:\\Warehouse\\财务票据\\差旅发票.pdf',
      fileName: '差旅发票.pdf',
      category: '财务票据',
      reason: '命中发票关键词',
      status: 'moved',
      createdAt: Date.UTC(2026, 11, 7, 5, 10, 0),
      updatedAt: Date.UTC(2026, 11, 7, 5, 10, 0),
    },
    {
      entryId: 'org-2',
      petId: 'avenlo-pet',
      sourcePath: 'D:\\Desktop\\Design\\hero-banner.psd',
      targetPath: 'D:\\Warehouse\\模板素材\\hero-banner.psd',
      fileName: 'hero-banner.psd',
      category: '模板素材',
      reason: '设计源文件',
      status: 'refiled',
      createdAt: Date.UTC(2026, 11, 7, 4, 20, 0),
      updatedAt: Date.UTC(2026, 11, 7, 4, 30, 0),
    },
    {
      entryId: 'org-3',
      petId: 'avenlo-pet',
      sourcePath: 'D:\\Desktop\\Photos\\holiday.png',
      targetPath: 'D:\\Desktop\\Photos\\holiday.png',
      fileName: 'holiday.png',
      category: '照片图片',
      reason: '图片归档',
      status: 'undone',
      createdAt: Date.UTC(2026, 11, 7, 3, 0, 0),
      updatedAt: Date.UTC(2026, 11, 7, 3, 5, 0),
    },
  ]
}

function pageFixture(overrides?: Partial<PetPageProps>) {
  const view = petFixture()
  view.profile.desktopInteraction = {
    desktopWatchEnabled: false,
    warehouseDir: 'D:\\Warehouse',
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

describe('PetOrganizerLedgerSection visual history ledger UI', () => {
  it('loads entries, displays metadata/paths/timestamps, and supports status pill + search + refresh filtering', async () => {
    const all = sampleEntries()
    const listOrganizedEntries = vi.fn<NonNullable<PetPageProps['listOrganizedEntries']>>(
      async (req?: PetListOrganizedEntriesRequest) => {
        if (req?.status === 'moved') return all.filter(item => item.status !== 'undone')
        if (req?.status === 'undone') return all.filter(item => item.status === 'undone')
        return all
      },
    )
    const listOrganizeCategories = vi.fn<NonNullable<PetPageProps['listOrganizeCategories']>>(
      async () => ['财务票据', '文档', '工作项目', '模板素材'],
    )

    const { props } = pageFixture({
      listOrganizedEntries,
      listOrganizeCategories,
      openOrganizedEntry: vi.fn(async () => ({ ok: true })),
      refileOrganizedEntry: vi.fn(async () => ({ ok: true })),
      undoOrganizedEntry: vi.fn(async () => ({ ok: true })),
    })
    render(<PetPage {...props} />)

    const ledger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    expect(ledger).not.toBeNull()

    await waitFor(() => {
      expect(listOrganizedEntries).toHaveBeenCalledWith({ limit: 50, status: 'all' }, expect.any(AbortSignal))
      expect(within(ledger).getByText('差旅发票.pdf')).toBeTruthy()
      expect(within(ledger).getByText('hero-banner.psd')).toBeTruthy()
      expect(within(ledger).getByText('holiday.png')).toBeTruthy()
    })

    // Full paths preserved in title attributes and timestamps rendered in <time>
    const movedRow = ledger.querySelector('[data-ledger-entry-id="org-1"]') as HTMLElement
    expect(within(movedRow).getByTitle('D:\\Desktop\\Work\\2026\\差旅发票.pdf')).toBeTruthy()
    expect(within(movedRow).getByTitle('D:\\Warehouse\\财务票据\\差旅发票.pdf')).toBeTruthy()
    expect(movedRow.querySelector('time')?.getAttribute('dateTime')).toBe('2026-12-07T05:10:00.000Z')
    const trigger = ledgerTrigger(movedRow)
    expect(within(movedRow).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    for (const name of [zh.organizerLedgerActionReveal, zh.organizerLedgerActionRefile, zh.organizerLedgerActionUndo]) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy()
    }
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)

    // Undone rows show status badge without warehouse actions
    const undoneRow = ledger.querySelector('[data-ledger-entry-id="org-3"]') as HTMLElement
    expect(undoneRow.textContent).toContain(zh.organizerLedgerStatusUndone)
    expect(within(undoneRow).queryByRole('button')).toBeNull()

    // Status pill filtering: 已收纳
    const filterGroup = within(ledger).getByRole('group', { name: zh.organizerLedgerStatusFilterLabel })
    await act(async () => {
      fireEvent.click(within(filterGroup).getByRole('button', { name: zh.organizerLedgerFilterMoved }))
    })
    await waitFor(() => {
      expect(listOrganizedEntries).toHaveBeenCalledWith({ limit: 50, status: 'moved' }, expect.any(AbortSignal))
      expect(ledger.querySelector('[data-ledger-entry-id="org-1"]')).not.toBeNull()
      expect(ledger.querySelector('[data-ledger-entry-id="org-2"]')).not.toBeNull()
      expect(ledger.querySelector('[data-ledger-entry-id="org-3"]')).toBeNull()
    })

    // Status pill filtering: 已撤销
    await act(async () => {
      fireEvent.click(within(filterGroup).getByRole('button', { name: zh.organizerLedgerFilterUndone }))
    })
    await waitFor(() => {
      expect(listOrganizedEntries).toHaveBeenCalledWith({ limit: 50, status: 'undone' }, expect.any(AbortSignal))
      expect(ledger.querySelector('[data-ledger-entry-id="org-3"]')).not.toBeNull()
      expect(ledger.querySelector('[data-ledger-entry-id="org-1"]')).toBeNull()
    })

    // Back to 全部, then instant search by category/filename + clear filter
    await act(async () => {
      fireEvent.click(within(filterGroup).getByRole('button', { name: zh.organizerLedgerFilterAll }))
    })
    await waitFor(() => {
      expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(3)
    })

    const searchInput = within(ledger).getByPlaceholderText(zh.organizerLedgerSearchPlaceholder)
    fireEvent.change(searchInput, { target: { value: '模板素材' } })
    await waitFor(() => {
      expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(1)
      expect(ledger.querySelector('[data-ledger-entry-id="org-2"]')).not.toBeNull()
    })

    fireEvent.change(searchInput, { target: { value: 'does-not-exist' } })
    await waitFor(() => {
      expect(within(ledger).getByText(zh.organizerLedgerNoMatches)).toBeTruthy()
    })
    fireEvent.click(within(ledger).getByRole('button', { name: zh.organizerLedgerClearSearch }))
    await waitFor(() => {
      expect(ledger.querySelectorAll('[data-ledger-entry-id]')).toHaveLength(3)
    })

    // Refresh button triggers reload
    const callsBeforeRefresh = listOrganizedEntries.mock.calls.length
    await act(async () => {
      fireEvent.click(within(ledger).getByRole('button', { name: zh.organizerLedgerRefresh }))
    })
    await waitFor(() => {
      expect(listOrganizedEntries.mock.calls.length).toBeGreaterThan(callsBeforeRefresh)
    })
  })

  it('reveals in Explorer, refiles category via inline picker, and updates status in place on confirmed undo', async () => {
    const initial = sampleEntries().slice(0, 1)
    const entry = initial[0]!
    const listOrganizedEntries = vi.fn<NonNullable<PetPageProps['listOrganizedEntries']>>(async () => initial)
    const listOrganizeCategories = vi.fn<NonNullable<PetPageProps['listOrganizeCategories']>>(
      async () => ['财务票据', '文档', '工作项目'],
    )
    const openOrganizedEntry = vi.fn<NonNullable<PetPageProps['openOrganizedEntry']>>(
      async () => ({ ok: true, entry }),
    )
    const refiledEntry: PetOrganizedEntry = {
      ...entry,
      category: '文档',
      targetPath: 'D:\\Warehouse\\文档\\差旅发票.pdf',
      status: 'refiled',
      updatedAt: Date.UTC(2026, 11, 7, 5, 20, 0),
    }
    const refileOrganizedEntry = vi.fn<NonNullable<PetPageProps['refileOrganizedEntry']>>(
      async () => ({ ok: true, entry: refiledEntry }),
    )
    const undoneEntry: PetOrganizedEntry = {
      ...refiledEntry,
      targetPath: entry.sourcePath,
      status: 'undone',
      updatedAt: Date.UTC(2026, 11, 7, 5, 25, 0),
    }
    const undoOrganizedEntry = vi.fn<NonNullable<PetPageProps['undoOrganizedEntry']>>(
      async () => ({ ok: true, entry: undoneEntry }),
    )

    const { props } = pageFixture({
      listOrganizedEntries,
      listOrganizeCategories,
      openOrganizedEntry,
      refileOrganizedEntry,
      undoOrganizedEntry,
    })
    render(<PetPage {...props} />)

    const ledger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    await waitFor(() => {
      expect(ledger.querySelector('[data-ledger-entry-id="org-1"]')).not.toBeNull()
    })

    const row = ledger.querySelector('[data-ledger-entry-id="org-1"]') as HTMLElement

    // 1. Reveal in Explorer
    selectAction(row, zh.organizerLedgerActionReveal)
    await waitFor(() => {
      expect(openOrganizedEntry).toHaveBeenCalledWith({ entryId: 'org-1' }, expect.any(AbortSignal))
      expect(within(ledger).getByRole('status').textContent).toContain('差旅发票.pdf')
    })

    // 2. Inline category refile picker -> select 文档 -> confirm
    selectAction(row, zh.organizerLedgerActionRefile)
    const picker = row.querySelector('[data-ledger-refile-picker="org-1"]') as HTMLElement
    expect(picker).not.toBeNull()

    const confirmBtn = within(picker).getByRole('button', { name: zh.organizerLedgerRefileConfirm }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    const selectTrigger = within(picker).getByRole('button', { name: zh.organizerLedgerRefileSelectLabel })
    fireEvent.click(selectTrigger)
    const docMenuItem = await screen.findByRole('menuitem', { name: '文档' })
    fireEvent.click(docMenuItem)
    expect(confirmBtn.disabled).toBe(false)

    await act(async () => { fireEvent.click(confirmBtn) })
    await waitFor(() => {
      expect(refileOrganizedEntry).toHaveBeenCalledWith(
        {
          petId: 'avenlo-pet',
          entryId: 'org-1',
          category: '文档',
          warehouseDir: 'D:\\Warehouse',
        },
        expect.any(AbortSignal),
      )
      expect(row.getAttribute('data-ledger-status')).toBe('refiled')
      expect(row.textContent).toContain('文档')
      expect(row.textContent).toContain(zh.organizerLedgerStatusRefiled)
      expect(within(row).getByTitle('D:\\Warehouse\\文档\\差旅发票.pdf')).toBeTruthy()
      expect(row.querySelector('[data-ledger-refile-picker="org-1"]')).toBeNull()
      expect(within(ledger).getByRole('status').textContent).toContain('文档')
    })

    // 3. Two-step inline undo confirmation prevents accidental file moves
    selectAction(row, zh.organizerLedgerActionUndo)
    expect(undoOrganizedEntry).not.toHaveBeenCalled()
    const confirmUndoBtn = within(row).getByRole('button', { name: zh.organizerLedgerActionUndoConfirm })
    expect(confirmUndoBtn.hasAttribute('data-danger-confirm')).toBe(true)

    // Cancelling resets back to the closed menu without calling RPC
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: zh.cancel }))
    })
    expect(undoOrganizedEntry).not.toHaveBeenCalled()
    expect(ledgerTrigger(row).getAttribute('aria-expanded')).toBe('false')

    // Confirming executes undo and updates status to undone
    selectAction(row, zh.organizerLedgerActionUndo)
    await act(async () => {
      fireEvent.click(within(row).getByRole('button', { name: zh.organizerLedgerActionUndoConfirm }))
    })
    await waitFor(() => {
      expect(undoOrganizedEntry).toHaveBeenCalledWith({ entryId: 'org-1' }, expect.any(AbortSignal))
      expect(row.getAttribute('data-ledger-status')).toBe('undone')
      expect(row.textContent).toContain(zh.organizerLedgerStatusUndone)
      expect(within(row).queryByRole('button')).toBeNull()
      expect(within(ledger).getByRole('status').textContent).toContain('差旅发票.pdf')
    })
  })

  it('renders clean empty state, error feedback, and aborts pending fetches on unmount', async () => {
    // 1. Empty state
    const { props: emptyProps } = pageFixture({
      listOrganizedEntries: vi.fn(async () => []),
    })
    const first = render(<PetPage {...emptyProps} />)
    const emptyLedger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    await waitFor(() => {
      expect(within(emptyLedger).getByText(zh.organizerLedgerEmpty)).toBeTruthy()
    })
    first.unmount()

    // 2. Action error + load error surfaces role="alert"
    const openFailed = vi.fn<NonNullable<PetPageProps['openOrganizedEntry']>>(
      async () => ({ ok: false, error: '目标文件已不存在' }),
    )
    const { props: errorProps } = pageFixture({
      listOrganizedEntries: vi.fn(async () => sampleEntries().slice(0, 1)),
      openOrganizedEntry: openFailed,
    })
    const second = render(<PetPage {...errorProps} />)
    const errorLedger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    await waitFor(() => {
      expect(errorLedger.querySelector('[data-ledger-entry-id="org-1"]')).not.toBeNull()
    })
    selectAction(errorLedger, zh.organizerLedgerActionReveal)
    await waitFor(() => {
      expect(within(errorLedger).getByRole('alert').textContent).toContain('目标文件已不存在')
    })
    second.unmount()

    // 2b. Load failure surfaces role="alert"
    const { props: loadFailProps } = pageFixture({
      listOrganizedEntries: vi.fn(async () => { throw new Error('sqlite busy') }),
    })
    const loadFailRender = render(<PetPage {...loadFailProps} />)
    const loadFailLedger = document.querySelector('[data-pet-organizer-ledger]') as HTMLElement
    await waitFor(() => {
      const alert = within(loadFailLedger).getByRole('alert')
      expect(alert.textContent).toContain(zh.organizerLedgerLoadFailed)
      expect(alert.textContent).toContain('sqlite busy')
    })
    loadFailRender.unmount()

    // 3. Pending fetch aborts cleanly on unmount
    let capturedSignal: AbortSignal | undefined
    const pendingList = vi.fn<NonNullable<PetPageProps['listOrganizedEntries']>>(
      (_req, signal) => {
        capturedSignal = signal
        return new Promise<readonly PetOrganizedEntry[]>(() => {})
      },
    )
    const { props: pendingProps } = pageFixture({ listOrganizedEntries: pendingList })
    const third = render(<PetPage {...pendingProps} />)
    await waitFor(() => {
      expect(capturedSignal).toBeDefined()
      expect(capturedSignal?.aborted).toBe(false)
    })
    third.unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('wires all five organizer ledger callbacks through mountPetUi settings.section injection', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)

    const initial = petFixture()
    const entry = sampleEntries()[0]!
    const listOrganizedEntries = vi.fn(async () => ({ ok: true as const, value: [entry] }))
    const listOrganizeCategories = vi.fn(async () => ({ ok: true as const, value: ['财务票据', '文档'] as readonly string[] }))
    const openOrganizedEntry = vi.fn(async () => ({ ok: true as const, value: { ok: true, entry } }))
    const refileOrganizedEntry = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, entry: { ...entry, category: '文档', status: 'refiled' as const } },
    }))
    const undoOrganizedEntry = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, entry: { ...entry, status: 'undone' as const } },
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
      listOrganizedEntries,
      listOrganizeCategories,
      openOrganizedEntry,
      refileOrganizedEntry,
      undoOrganizedEntry,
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

      const slotEntry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
      const injected: unknown = Reflect.apply(slotEntry!.inject!, undefined, [])
      if (!isPetPageInjected(injected)) throw new Error('missing pet page injection')

      const sig = new AbortController().signal
      expect(await injected.listOrganizedEntries!({ limit: 20, status: 'moved' }, sig)).toEqual([entry])
      expect(await injected.listOrganizeCategories!(sig)).toEqual(['财务票据', '文档'])
      expect(await injected.openOrganizedEntry!({ entryId: entry.entryId }, sig)).toEqual({ ok: true, entry })
      expect(await injected.refileOrganizedEntry!({ petId: 'avenlo-pet', entryId: entry.entryId, category: '文档' }, sig))
        .toMatchObject({ ok: true, entry: { category: '文档', status: 'refiled' } })
      expect(await injected.undoOrganizedEntry!({ entryId: entry.entryId }, sig))
        .toMatchObject({ ok: true, entry: { status: 'undone' } })

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
