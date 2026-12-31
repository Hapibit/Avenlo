// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { zh, type KnowledgeUiKey } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const t = (key: KnowledgeUiKey) => zh[key]

describe('KnowledgeSettingsLazy', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    vi.resetModules()
  })

  afterEach(async () => {
    if (root !== null) {
      await act(async () => { root?.unmount() })
      root = null
    }
    container.remove()
    vi.doUnmock('../src/client/KnowledgeSettingsPage.tsx')
    globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
  })

  it('renders a loading skeleton while the lazy page chunk is pending', async () => {
    let resolveChunk!: (mod: { KnowledgeSettings: () => null }) => void
    vi.doMock('../src/client/KnowledgeSettingsPage.tsx', () => new Promise<{ KnowledgeSettings: () => null }>((resolve) => {
      resolveChunk = resolve
    }))
    const { KnowledgeSettings } = await import('../src/client/KnowledgeSettingsLazy.tsx')

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeSettings
          t={t as never}
          useWorkspaces={s => s({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null })}
          useSettingsSession={s => s(undefined)}
          embedding={{} as never}
          useEmbeddingSettings={s => s({} as never)}
          workspaceStatus={vi.fn()}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          workspaceFiles={vi.fn()}
          uploadWorkspaceFile={vi.fn()}
        />,
      )
    })

    const skeleton = container.querySelector('[role="status"]')
    expect(skeleton).not.toBeNull()
    expect(skeleton?.getAttribute('aria-busy')).toBe('true')
    expect(skeleton?.getAttribute('aria-label')).toBe(zh.settingsLoading)

    await act(async () => {
      resolveChunk({ KnowledgeSettings: () => null })
      await Promise.resolve()
    })
  })

  it('catches render/import failures in an ErrorBoundary and recovers when Retry is clicked', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldFail = true
    vi.doMock('../src/client/KnowledgeSettingsPage.tsx', () => ({
      KnowledgeSettings: () => {
        if (shouldFail) throw new Error('chunk boom')
        return <div data-testid="recovered-kb">ok</div>
      },
    }))
    const { KnowledgeSettings } = await import('../src/client/KnowledgeSettingsLazy.tsx')

    try {
      root = createRoot(container)
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={t as never}
            useWorkspaces={s => s({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null })}
            useSettingsSession={s => s(undefined)}
            embedding={{} as never}
            useEmbeddingSettings={s => s({} as never)}
            workspaceStatus={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh.settingsLoadError)
      })

      shouldFail = false
      const retryBtn = container.querySelector<HTMLButtonElement>('[role="alert"] button')
      expect(retryBtn?.textContent).toBe(zh.settingsLoadRetry)
      await act(async () => { retryBtn?.click() })
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="recovered-kb"]')?.textContent).toBe('ok')
      })
    } finally {
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})
