// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en } from '../src/client/locales.ts'
import { CommandPalette } from '../src/client/CommandPalette.tsx'
import type { CommandPaletteAdapter, CommandPaletteSnapshot } from '../src/client/palette-model.ts'

const enT: Parameters<typeof CommandPalette>[0]['t'] = makeTranslate(en, commonEn)

function makeAdapter(): CommandPaletteAdapter {
  const snapshot: CommandPaletteSnapshot = {
    activeSessionId: 's1' as SessionId,
    activePanelId: null,
    mainPanels: new Set(['conversation']),
    settingsSections: new Set(['general']),
    hasSettingsShell: true,
    hasNewSession: true,
    hasPluginMcpEntry: false,
    workspaces: [],
    sessions: [],
    archivedSessionIds: new Set(),
    commands: [],
    themePreference: 'dark',
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    actions: {
      startSession: vi.fn(),
      openPanel: vi.fn(),
      openMcpServers: vi.fn(),
      openSettings: vi.fn(),
      openWorkspace: vi.fn(),
      openSession: vi.fn(),
      invokeCommand: vi.fn(() => true),
      setTheme: vi.fn(),
    },
  }
}

function makeRect(left: number, width: number): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height: 900,
    right: left + width,
    bottom: 900,
    toJSON: () => ({}),
  }
}

describe('F2-2 V-06: CommandPalette centers on main content column and avoids mask-image clipping', () => {
  const originalInnerWidth = window.innerWidth

  afterEach(() => {
    cleanup()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
    delete document.documentElement.dataset.platform
  })

  it('centers the dialog horizontally over the main content column when the sidebar shifts it off viewport center', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })

    const mainPanel = document.createElement('div')
    const mainSlot = document.createElement('div')
    mainSlot.setAttribute('data-slot', 'main')
    mainPanel.append(mainSlot)
    document.body.append(mainPanel)

    // Simulates display:contents slot anchor (0 width) inside AppFrame .mainPanel (left 300, width 1140).
    vi.spyOn(mainSlot, 'getBoundingClientRect').mockReturnValue(makeRect(0, 0))
    const panelRectSpy = vi.spyOn(mainPanel, 'getBoundingClientRect').mockReturnValue(makeRect(300, 1140))

    try {
      render(<CommandPalette palette={makeAdapter()} t={enT} />)
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })

      const dialog = screen.getByRole('dialog')
      // mainCenter = 300 + 570 = 870; viewportCenter = 720; offset = +150px.
      expect(dialog.style.getPropertyValue('--dsh-command-palette-offset-x')).toBe('150px')

      // When both left (260px) and right (420px) sidebars are open: main = [260, 1020], center = 640 -> offset = -80px.
      panelRectSpy.mockReturnValue(makeRect(260, 760))
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(dialog.style.getPropertyValue('--dsh-command-palette-offset-x')).toBe('-80px')
    } finally {
      mainPanel.remove()
    }
  })

  it('removes mask-image clipping from .results and applies --dsh-command-palette-offset-x on .panel', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/client/CommandPalette.module.css'), 'utf8')
    const panel = /\.panel\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    const results = /\.results\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(panel).toContain('left: var(--dsh-command-palette-offset-x, 0px);')
    expect(results).not.toContain('mask-image')
    expect(results).not.toContain('-webkit-mask-image')
    expect(results).toContain('padding: 8px 8px 12px;')
  })
})
