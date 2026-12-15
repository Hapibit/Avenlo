// @vitest-environment jsdom
/**
 * CommandPalette unit & integration spec:
 * - Global Cmd+K / Ctrl+K toggle, non-preemption when defaultPrevented or in dedicated search inputs
 * - Fuzzy search across navigation/settings, workspaces, recent sessions, slash commands, and themes
 * - Keyboard ArrowUp/ArrowDown wrap + scrollIntoView + Enter execution + Escape / backdrop dismissal
 * - Full Cordis `apply(ctx)` shell.overlay registration and live service dispatch
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { TestSessions, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import {
  apply,
  CommandPalette,
  inject,
  scorePaletteItem,
  type CommandPaletteActions,
  type CommandPaletteAdapter,
  type CommandPaletteInjected,
  type CommandPaletteSnapshot,
  type PaletteThemePreference,
} from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

const sid = (id: string): SessionId => id as SessionId
const t: Parameters<typeof CommandPalette>[0]['t'] = makeTranslate(zh, commonZh)

const scrollIntoView = vi.fn()
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeSession(id: string, title: string, updatedAt: number, main = false): SessionSummary {
  return {
    id: sid(id),
    title,
    displayTitle: title,
    updatedAt,
    createdAt: updatedAt - 1000,
    blank: false,
    running: false,
    retainedBy: main ? { mainView: 1 } : {},
  } as never
}

function createFakeAdapter(overrides: Partial<CommandPaletteSnapshot> = {}) {
  const store = createSnapshotStore<CommandPaletteSnapshot>({
    activeSessionId: sid('sess-1'),
    activePanelId: null,
    mainPanels: new Set(['conversation', 'avenlo-companion', 'schedules', 'avenlo-graph-panel', 'plugins']),
    settingsSections: new Set(['general', 'models', 'avenlo-voice', 'avenlo-pet', 'avenlo-knowledge', 'avenlo-memory']),
    hasSettingsShell: true,
    hasNewSession: true,
    hasPluginMcpEntry: true,
    workspaces: [
      { workspaceId: 'ws-alpha', title: 'Avenlo Core', directory: '/work/avenlo', sessionIds: [sid('sess-1')] },
      { workspaceId: 'ws-docs', title: 'Design Notes', directory: '/work/notes', sessionIds: [sid('sess-2')] },
    ],
    sessions: [
      makeSession('sess-1', '重构全局快捷键面板', 2000, true),
      makeSession('sess-2', '排查 MCP 工具连接', 1500, false),
    ],
    archivedSessionIds: new Set(),
    commands: [
      { name: 'plan', label: '计划', description: '进入或退出计划模式', needsInput: false },
      { name: 'compact', label: '压缩', description: '压缩以上对话内容', needsInput: false },
      { name: 'goal', label: '目标', description: '设置或查看长期任务目标', needsInput: true, claimText: '/目标 ' },
    ],
    themePreference: 'light',
    ...overrides,
  })
  const actions = {
    startSession: vi.fn(),
    openPanel: vi.fn(),
    openMcpServers: vi.fn(),
    openSettings: vi.fn(),
    openWorkspace: vi.fn(),
    openSession: vi.fn(),
    invokeCommand: vi.fn(() => true),
    setTheme: vi.fn((pref: PaletteThemePreference) => {
      store.set({ ...store.getSnapshot(), themePreference: pref })
    }),
  } satisfies CommandPaletteActions
  const adapter: CommandPaletteAdapter = {
    getSnapshot: () => store.getSnapshot(),
    subscribe: listener => store.subscribe(listener),
    actions,
  }
  return { adapter, actions, store }
}

function isPaletteAdapter(value: unknown): value is CommandPaletteAdapter {
  return typeof value === 'object'
    && value !== null
    && 'getSnapshot' in value
    && typeof value.getSnapshot === 'function'
    && 'subscribe' in value
    && typeof value.subscribe === 'function'
    && 'actions' in value
    && typeof value.actions === 'object'
    && value.actions !== null
}

describe('CommandPalette', () => {
  it('opens plugin navigation directly and ignores obsolete Settings entries', () => {
    const { adapter, actions, store } = createFakeAdapter()
    render(<CommandPalette palette={adapter} t={t} />)
    const open = (): void => { fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true }) }
    open()
    fireEvent.click(screen.getByText(zh['palette.nav.plugins']))
    expect(actions.openPanel).toHaveBeenCalledWith('plugins')
    open()
    fireEvent.click(screen.getByText(zh['palette.nav.mcpServers']))
    expect(actions.openMcpServers).toHaveBeenCalledOnce()
    expect(actions.openSettings).not.toHaveBeenCalled()
    store.set({ ...store.getSnapshot(), hasPluginMcpEntry: false, settingsSections: new Set(['mcp-servers']) })
    open()
    expect(screen.queryByText(zh['palette.nav.mcpServers'])).toBeNull()
  })

  it('opens and toggles closed on Cmd+K and Ctrl+K, and closes on Escape or backdrop click', () => {
    const { adapter } = createFakeAdapter()
    render(<CommandPalette palette={adapter} t={t} />)
    expect(screen.queryByRole('dialog')).toBeNull()

    // macOS Cmd+K opens palette and focuses search input.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    const dialog = screen.getByRole('dialog', { name: zh['palette.dialogAria'] })
    expect(dialog).toBeTruthy()
    const search = screen.getByRole('textbox', { name: zh['palette.searchAria'] })
    expect(document.activeElement).toBe(search)

    // Ctrl+K while open toggles closed.
    fireEvent.keyDown(search, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()

    // Ctrl+K reopens; Escape closes.
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('textbox', { name: zh['palette.searchAria'] }), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    // Backdrop click closes.
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(screen.getByRole('dialog')).toBeTruthy()
    const backdrop = document.querySelector('[role="presentation"] > [aria-hidden="true"]') as HTMLElement
    fireEvent.click(backdrop)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not preempt Mod+K when defaultPrevented or when focus is in a dedicated search input', () => {
    const { adapter } = createFakeAdapter()
    render(
      <div>
        <input type="search" aria-label="Memory search" />
        <div data-mod-k-owner="">
          <input type="text" aria-label="Custom owner" />
        </div>
        <CommandPalette palette={adapter} t={t} />
      </div>,
    )

    // 1. Pre-prevented event must not open palette.
    const prevented = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })
    prevented.preventDefault()
    act(() => { document.body.dispatchEvent(prevented) })
    expect(screen.queryByRole('dialog')).toBeNull()

    // 2. Active <input type="search"> (e.g. memory page search) must not be hijacked.
    const memorySearch = screen.getByRole('searchbox', { name: 'Memory search' })
    memorySearch.focus()
    fireEvent.keyDown(memorySearch, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()

    // 3. Control under [data-mod-k-owner] must not be hijacked.
    const customOwner = screen.getByRole('textbox', { name: 'Custom owner' })
    customOwner.focus()
    fireEvent.keyDown(customOwner, { key: 'k', metaKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders Quick Actions and all four live categories in empty state, plus keyboard hint footer', () => {
    const { adapter } = createFakeAdapter()
    render(<CommandPalette palette={adapter} t={t} />)
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })

    expect(document.querySelector('[data-palette-group="quick"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-group="navigation"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-group="workspaces"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-group="sessions"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-group="commands"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-group="theme"]')).not.toBeNull()
    expect(screen.getByText(zh['palette.footerNavigate'])).toBeTruthy()
    expect(screen.getByText(zh['palette.footerExecute'])).toBeTruthy()
    expect(screen.getByText(zh['palette.footerClose'])).toBeTruthy()
  })

  it('fuzzy-filters across pages, workspaces, sessions, slash commands, and themes, and executes via Enter or click', () => {
    const { adapter, actions } = createFakeAdapter()
    render(<CommandPalette palette={adapter} t={t} />)
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    const search = screen.getByRole('textbox', { name: zh['palette.searchAria'] })

    // Fuzzy match slash command by /plan.
    fireEvent.change(search, { target: { value: '/plan' } })
    expect(document.querySelector('[data-palette-item="command:plan"]')).not.toBeNull()
    expect(document.querySelector('[data-palette-item="command:compact"]')).toBeNull()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(actions.invokeCommand).toHaveBeenCalledWith(sid('sess-1'), 'plan')
    expect(screen.queryByRole('dialog')).toBeNull()

    // Reopen and navigate with ArrowDown / ArrowUp and execute system theme.
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true })
    const search2 = screen.getByRole('textbox', { name: zh['palette.searchAria'] })
    fireEvent.change(search2, { target: { value: '主题' } })
    const rows = document.querySelectorAll<HTMLButtonElement>('[data-palette-item^="theme:"]')
    expect(rows.length).toBe(3)
    expect(rows[0]!.getAttribute('data-palette-active')).toBe('true')
    fireEvent.keyDown(search2, { key: 'ArrowDown' })
    expect(rows[1]!.getAttribute('data-palette-active')).toBe('true')
    expect(scrollIntoView).toHaveBeenCalled()
    fireEvent.keyDown(search2, { key: 'ArrowUp' })
    expect(rows[0]!.getAttribute('data-palette-active')).toBe('true')
    // Wrap from first to last on ArrowUp.
    fireEvent.keyDown(search2, { key: 'ArrowUp' })
    expect(rows[2]!.getAttribute('data-palette-active')).toBe('true')
    fireEvent.keyDown(search2, { key: 'Enter' })
    expect(actions.setTheme).toHaveBeenCalledWith('system')

    // Reopen and search workspace + session + no-match state + clear button.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    const search3 = screen.getByRole('textbox', { name: zh['palette.searchAria'] })
    fireEvent.change(search3, { target: { value: 'MCP 工具连接' } })
    const sessionRow = document.querySelector<HTMLButtonElement>('[data-palette-item="session:sess-2"]')
    expect(sessionRow).not.toBeNull()
    fireEvent.click(sessionRow!)
    expect(actions.openSession).toHaveBeenCalledWith(sid('sess-2'))

    // No-match empty state and clear button.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    const search4 = screen.getByRole('textbox', { name: zh['palette.searchAria'] })
    fireEvent.change(search4, { target: { value: 'zzzz-no-such-command' } })
    expect(screen.getByText(zh['palette.emptyTitle'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['palette.clearSearch'] }))
    expect(document.querySelector('[data-palette-group="quick"]')).not.toBeNull()
  })

  it('scores prefix matches higher than loose subsequence matches', () => {
    const planItem = {
      id: 'command:plan',
      category: 'commands' as const,
      title: '计划',
      slashHint: '/plan',
      iconKind: 'command' as const,
      searchTerms: ['plan'],
      run: () => {},
    }
    const looseItem = {
      id: 'workspace:ws-1',
      category: 'workspaces' as const,
      title: 'playful-landing',
      iconKind: 'workspace' as const,
      searchTerms: [],
      run: () => {},
    }
    expect(scorePaletteItem(planItem, 'plan')).toBeGreaterThan(scorePaletteItem(looseItem, 'plan'))
  })

  it('registers command-palette in shell.overlay via apply(ctx) and dispatches live runtime actions', async () => {
    const ctx = new Context()
    const sources = new Map<string, InputTriggerSource>()
    ctx.provide('inputTriggers', {
      registerSource(src: InputTriggerSource) {
        sources.set(`${src.trigger} ${src.name}`, src)
        return () => { sources.delete(`${src.trigger} ${src.name}`) }
      },
    })
    const sessions = new TestSessions(async (action) => { await action() }, ctx)
    onTestFinished(async () => {
      await sessions.disposeScopes()
      await ctx.fiber.dispose()
    })
    ctx.provide('sessions', sessions)
    await sessions.add({ id: 's1' })
    const retained = sessions.retainFor(ctx, sid('s1'), { source: 'mainView' })

    const setDraft = vi.fn()
    const focus = vi.fn()
    retained.binding.ctx.provide('conversation', {
      input: {
        for: () => ({ setDraft, focus, notify: vi.fn() }),
      },
    })

    const execute = vi.fn(async () => ({ ok: true as const, value: { result: { kind: 'ok', text: '' } } }))
    const commandsRemote = {
      list: vi.fn(async () => ({
        ok: true as const,
        value: [
          { name: 'compact', description: 'Compact history', definitionId: '@deepseek-ai/dsh-command-compact' },
          { name: 'goal', description: 'Set goal', definitionId: '@deepseek-ai/dsh-command-goal', input: { hint: '<goal>' } },
        ],
      })),
      execute,
    }
    ctx.provide('remote', { commands: commandsRemote, $on: () => () => {} })
    ctx.provide('remote.commands', commandsRemote)

    const panelInfo = createSnapshotStore<{ activePanelId: string | null }>({ activePanelId: null })
    const selectPanel = vi.fn((id: string | null) => { panelInfo.set({ activePanelId: id }) })
    ctx.provide('layout', { panelInfo, selectPanel })

    const workspacesStore = createSnapshotStore({
      items: [{ workspaceId: 'ws-1', title: 'Main Repo', directory: '/repo', sessionIds: [sid('s1')] }],
      archivedSessionIds: [],
    })
    ctx.provide('workspaces', { list: workspacesStore })
    const startSession = vi.fn()
    const openSession = vi.fn()
    const openWorkspace = vi.fn(async () => {})
    ctx.provide('uiWorkspace', { startSession, openSession, openWorkspace })

    let themePref = 'light'
    const setTheme = vi.fn((next: string) => {
      themePref = next
      Reflect.apply(Reflect.get(ctx, 'emit') as (event: string) => void, ctx, ['theme/change'])
    })
    ctx.provide('theme', { getTheme: () => ({ preference: themePref }), setTheme })

    const openSection = vi.fn()
    const openSettings = vi.fn()
    await ctx.plugin(SlotRegistry).await()
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.input.overlay': { kind: 'list', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, (() => null) as never)
    ctx.slots.register({ name: 'main', key: 'plugins' } as never, (() => null) as never)
    ctx.slots.register({
      name: 'sidebar.settings',
      store: { create: () => ({ actions: { open: openSettings, openSection } }) },
    } as never, (() => null) as never)
    ctx.slots.register({ name: 'settings.section', id: 'models', order: 1 } as never, (() => null) as never)

    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const overlayEntries = ctx.slots.entries('shell.overlay')
    expect(overlayEntries.map(entry => entry.options.id)).toEqual(['command-palette'])
    const injected: CommandPaletteInjected = overlayEntries[0]!.inject!() as never

    render(<CommandPalette palette={injected.palette} t={t} />)
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })

    // Wait for warmed host commands (/compact, /goal) to arrive.
    await vi.waitFor(() => {
      expect(document.querySelector('[data-palette-item="command:compact"]')).not.toBeNull()
    })

    // Execute /goal (requires input) -> inserts draft into composer & focuses.
    fireEvent.click(document.querySelector('[data-palette-item="command:goal"]')!)
    expect(setDraft).toHaveBeenCalledWith('/目标 ')
    expect(focus).toHaveBeenCalled()

    // Reopen and execute bare host command /compact -> calls remote.commands.execute.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    fireEvent.click(document.querySelector('[data-palette-item="command:compact"]')!)
    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledWith(sid('s1'), '/compact', [])
    })

    // Reopen and open Models settings section.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    fireEvent.click(document.querySelector('[data-palette-item="settings:models"]')!)
    expect(openSection).toHaveBeenCalledWith('models')

    // Reopen and switch theme to dark.
    fireEvent.keyDown(document.body, { key: 'k', metaKey: true })
    fireEvent.click(document.querySelector('[data-palette-item="theme:dark"]')!)
    expect(setTheme).toHaveBeenCalledWith('dark')

    await fiber.dispose()
    expect(ctx.slots.entries('shell.overlay')).toHaveLength(0)
  })

  it('dynamically tracks late-mounted optional services, disposes temporary settings stores, and logs failures', async () => {
    const ctx = new Context()
    ctx.provide('inputTriggers', {
      registerSource: () => () => {},
    })
    const sessions = new TestSessions(async (action) => { await action() }, ctx)
    onTestFinished(async () => {
      await sessions.disposeScopes()
      await ctx.fiber.dispose()
    })
    ctx.provide('sessions', sessions)
    const commandsRemote = { list: () => Promise.resolve({ ok: true as const, value: [] }) }
    ctx.provide('remote', { commands: commandsRemote, $on: () => () => {} })
    ctx.provide('remote.commands', commandsRemote)
    await ctx.plugin(SlotRegistry).await()
    const disposeSettings = vi.fn()
    const openSection = vi.fn()
    const closeSettings = vi.fn()
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.input.overlay': { kind: 'list', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, (() => null) as never)
    ctx.slots.register({
      name: 'sidebar.settings',
      store: { create: () => ({ actions: { openSection, close: closeSettings }, dispose: disposeSettings }) },
    } as never, (() => null) as never)

    const locale = new LocaleRuntime(ctx)
    ctx.provide('locale', locale)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const rawInjected = ctx.slots.entries('shell.overlay')[0]!.inject!()
    const candidate = rawInjected['palette']
    if (!isPaletteAdapter(candidate)) throw new Error('expected CommandPaletteAdapter')
    const injected: CommandPaletteInjected = { palette: candidate }
    const palette = injected.palette
    const changes = vi.fn()
    const unsub = palette.subscribe(changes)
    onTestFinished(unsub)

    expect(palette.getSnapshot().activePanelId).toBeNull()
    expect(palette.getSnapshot().workspaces).toEqual([])
    expect(palette.getSnapshot().hasNewSession).toBe(false)
    expect(palette.getSnapshot().themePreference).toBeUndefined()
    expect(palette.getSnapshot().hasPluginMcpEntry).toBe(false)

    // Late-mount optional services after subscribe().
    const panelInfo = createSnapshotStore<{ activePanelId: string | null }>({ activePanelId: 'schedules' })
    const disposeLayout = ctx.provide('layout', { panelInfo, selectPanel: vi.fn() })
    expect(palette.getSnapshot().activePanelId).toBe('schedules')
    panelInfo.set({ activePanelId: 'avenlo-companion' })
    expect(palette.getSnapshot().activePanelId).toBe('avenlo-companion')

    const workspacesStore = createSnapshotStore({
      items: [{ workspaceId: 'ws-late', title: 'Late WS', directory: '/late', sessionIds: [] }],
      archivedSessionIds: [],
    })
    const disposeWorkspaces = ctx.provide('workspaces', { list: workspacesStore })
    expect(palette.getSnapshot().workspaces.map(w => w.workspaceId)).toEqual(['ws-late'])

    const openWorkspace = vi.fn(async () => { throw new Error('workspace open failed') })
    ctx.provide('uiWorkspace', { startSession: vi.fn(), openSession: vi.fn(), openWorkspace })
    expect(palette.getSnapshot().hasNewSession).toBe(true)

    let themePref = 'dark'
    const setTheme = vi.fn((next: string) => {
      if (next === 'light') throw new Error('theme rejected')
      themePref = next
      Reflect.apply(Reflect.get(ctx, 'emit') as (event: string) => void, ctx, ['theme/change'])
    })
    ctx.provide('theme', { getTheme: () => ({ preference: themePref }), setTheme })
    expect(palette.getSnapshot().themePreference).toBe('dark')
    setTheme('system')
    expect(palette.getSnapshot().themePreference).toBe('system')

    const navigation = { openList: vi.fn(), openMcp: vi.fn() }
    ctx.provide('pluginNavigation', navigation)
    palette.actions.openPanel('plugins')
    palette.actions.openMcpServers()
    expect(navigation.openList).toHaveBeenCalledOnce()
    expect(navigation.openMcp).toHaveBeenCalledOnce()
    expect(closeSettings).toHaveBeenCalledTimes(2)
    expect(openSection).not.toHaveBeenCalled()
    expect(palette.getSnapshot().hasPluginMcpEntry).toBe(true)

    // openSettings disposes temporary store instance returned by store.create().
    disposeSettings.mockClear()
    palette.actions.openSettings('models')
    expect(openSection).toHaveBeenCalledWith('models')
    expect(disposeSettings).toHaveBeenCalledOnce()

    // openWorkspace and setTheme log failures instead of swallowing silently.
    const warnSpy = vi.spyOn(ctx.logger, 'warn')
    palette.actions.openWorkspace('ws-late')
    await vi.waitFor(() => {
      expect(warnSpy).toHaveBeenCalled()
    })
    const warnCallsBeforeTheme = warnSpy.mock.calls.length
    palette.actions.setTheme('light')
    expect(warnSpy.mock.calls.length).toBeGreaterThan(warnCallsBeforeTheme)

    // Disposing late-mounted services unsubscribes and resets snapshot fields.
    disposeLayout()
    disposeWorkspaces()
    expect(palette.getSnapshot().activePanelId).toBeNull()
    expect(palette.getSnapshot().workspaces).toEqual([])
    expect(changes).toHaveBeenCalled()

    await fiber.dispose()
  })
})
