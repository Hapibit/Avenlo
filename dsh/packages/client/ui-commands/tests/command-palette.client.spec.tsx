// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en, zh } from '../src/client/locales.ts'
import { CommandPalette } from '../src/client/CommandPalette.tsx'
import {
  buildPaletteItems,
  groupPaletteItems,
  type CommandPaletteActions,
  type CommandPaletteAdapter,
  type CommandPaletteSnapshot,
} from '../src/client/palette-model.ts'

const sid = (id: string): SessionId => id as SessionId
const zhT: Parameters<typeof CommandPalette>[0]['t'] = makeTranslate(zh, commonZh)
const enT: Parameters<typeof CommandPalette>[0]['t'] = makeTranslate(en, commonEn)

function snapshotOf(overrides: Partial<CommandPaletteSnapshot> = {}): CommandPaletteSnapshot {
  return {
    activeSessionId: sid('s1'),
    activePanelId: null,
    mainPanels: new Set(['conversation', 'avenlo-companion', 'avenlo-graph-panel', 'schedules', 'plugins']),
    settingsSections: new Set(['general', 'models', 'avenlo-voice', 'avenlo-pet', 'avenlo-knowledge', 'avenlo-memory']),
    hasSettingsShell: true,
    hasNewSession: true,
    hasPluginMcpEntry: false,
    workspaces: [],
    sessions: [],
    archivedSessionIds: new Set(),
    commands: [],
    themePreference: 'dark',
    ...overrides,
  }
}

function makeActions(): CommandPaletteActions {
  return {
    startSession: vi.fn(),
    openPanel: vi.fn(),
    openMcpServers: vi.fn(),
    openSettings: vi.fn(),
    openWorkspace: vi.fn(),
    openSession: vi.fn(),
    invokeCommand: vi.fn(() => true),
    setTheme: vi.fn(),
  }
}

describe('CommandPalette Avenlo entries', () => {
  it('includes companion, graph, voice, pet, knowledge, and memory only when live', () => {
    const actions = makeActions()
    const full = buildPaletteItems(snapshotOf(), actions, zhT)
    const ids = new Set(full.map(item => item.id))
    expect(ids.has('nav:companion')).toBe(true)
    expect(ids.has('nav:graph')).toBe(true)
    expect(ids.has('settings:avenlo-voice')).toBe(true)
    expect(ids.has('settings:avenlo-pet')).toBe(true)
    expect(ids.has('settings:avenlo-knowledge')).toBe(true)
    expect(ids.has('settings:avenlo-memory')).toBe(true)

    const minimal = buildPaletteItems(
      snapshotOf({ mainPanels: new Set(['conversation']), settingsSections: new Set(['general']) }),
      actions,
      enT,
    )
    const minIds = new Set(minimal.map(item => item.id))
    expect(minIds.has('nav:companion')).toBe(false)
    expect(minIds.has('nav:graph')).toBe(false)
    expect(minIds.has('settings:avenlo-voice')).toBe(false)
    expect(minIds.has('settings:avenlo-pet')).toBe(false)
    expect(minIds.has('settings:avenlo-knowledge')).toBe(false)
    expect(minIds.has('settings:avenlo-memory')).toBe(false)
  })

  it('opens on Mod+K on web, yields Mod+K on desktop while responding to Mod+Shift+K', () => {
    const openSettings = vi.fn()
    const actions: CommandPaletteActions = { ...makeActions(), openSettings }
    const snapshot = snapshotOf()
    const adapter: CommandPaletteAdapter = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      actions,
    }
    const { unmount } = render(<CommandPalette palette={adapter} t={zhT} />)
    try {
      delete document.documentElement.dataset.platform
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.getByRole('dialog')).toBeTruthy()
      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: '知识库' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(openSettings).toHaveBeenCalledWith('avenlo-knowledge')

      document.documentElement.dataset.platform = 'win32'
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.keyDown(window, { key: 'K', ctrlKey: true, shiftKey: true })
      expect(screen.getByRole('dialog')).toBeTruthy()
      act(() => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }) })
      expect(screen.queryByRole('dialog')).toBeNull()

      delete document.documentElement.dataset.platform
      const search = document.createElement('input')
      search.type = 'search'
      document.body.append(search)
      try {
        search.focus()
        fireEvent.keyDown(search, { key: 'k', code: 'KeyK', ctrlKey: true })
        expect(screen.queryByRole('dialog')).toBeNull()
        fireEvent.keyDown(search, { key: 'Process', code: 'KeyK', ctrlKey: true, shiftKey: true })
        expect(screen.getByRole('dialog')).toBeTruthy()
        act(() => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }) })
        expect(screen.queryByRole('dialog')).toBeNull()
      } finally {
        search.remove()
      }
    } finally {
      delete document.documentElement.dataset.platform
      unmount()
    }
  })

  it('filters Avenlo entries via fuzzy keywords', () => {
    const items = buildPaletteItems(snapshotOf(), makeActions(), zhT)
    const groups = groupPaletteItems(items, '桌宠', zhT)
    expect(groups.flatMap(g => g.items).some(item => item.id === 'settings:avenlo-pet')).toBe(true)
  })

  it('uses an opaque layer-1 surface without backdrop-filter on the palette panel', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/client/CommandPalette.module.css'), 'utf8')
    const panel = /\.panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(panel).toContain('background: var(--dsw-alias-bg-layer-1);')
    expect(panel).toContain('--dsw-elevation-stroke-color: var(--dsw-alias-border-l2);')
    expect(panel).toContain('box-shadow: var(--dsw-elevation-prominent);')
    expect(panel).not.toContain('backdrop-filter')
    expect(panel).not.toContain('light-dark(')
    expect(css).toMatch(/\.results\s*\{[^}]*overscroll-behavior:\s*contain;/)
    expect(css).not.toContain('mask-image:')
    expect(css).toMatch(/\.group \+ \.group\s*\{\s*margin-top:\s*16px;\s*\}/)
    expect(css).toMatch(/\.groupHeading\s*\{[^}]*font-size:\s*12px;/)
    expect(css).toMatch(/\.rowIcon\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/)
    expect(css).toMatch(/\.footer\s*\{[^}]*background:\s*var\(--dsw-alias-bg-layer-1\);/)
  })
})
