// @vitest-environment jsdom
/** V-04 & V-07 regressions: tokenized lazy skeletons, <=150ms tab motion, and folded memory paths. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryEmbeddingSettings, type MemoryProfileConfig } from '../src/client/embedding-settings.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import { MemoryLazyFallback, preloadMemoryLazyPanel } from '../src/client/memory-lazy-panels.tsx'
import { formatCompactMemoryPath, MemorySettingsPage } from '../src/client/MemorySettingsPage.tsx'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const fn of disposers.splice(0).reverse()) fn()
  cleanup()
})

function t(key: MemoryKey, params?: Readonly<Record<string, string | number>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

function createStaticForm(initial: MemoryProfileConfig = {}): ConfigForm<MemoryProfileConfig> {
  const snapshot: ConfigFormSnapshot<MemoryProfileConfig> = {
    status: 'ready',
    writable: true,
    revision: 1,
    value: initial,
    base: {},
    user: initial,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: vi.fn(),
    unset: vi.fn(),
    mutate: vi.fn(async () => true),
  }
}

describe('V-04 & V-07 UI review fixes (memory lazy skeleton, tab motion, folded paths)', () => {
  it('renders tokenized lazy skeletons instead of fallback={null} and caches preload promises', () => {
    const view = render(<MemoryLazyFallback variant="hero" />)
    const status = view.container.querySelector('[data-memory-lazy-skeleton="hero"]')
    expect(status).not.toBeNull()
    expect(status?.getAttribute('role')).toBe('status')
    expect(status?.getAttribute('aria-busy')).toBe('true')
    expect(status?.querySelectorAll('[aria-hidden="true"]').length).toBe(3)

    const lazySource = readFileSync(resolve(import.meta.dirname, '../src/client/memory-lazy-panels.tsx'), 'utf8')
    expect(lazySource).not.toContain('fallback={null}')
    expect(lazySource).toContain('fallback={<MemoryLazyFallback')

    const first = preloadMemoryLazyPanel('memorySettings')
    const second = preloadMemoryLazyPanel('memorySettings')
    expect(second).toBe(first)
  })

  it('caps MemoryEntry tab-slide transitions at <=150ms with reduced-motion guards and no legacy theme attr', () => {
    const cssSource = readFileSync(resolve(import.meta.dirname, '../src/client/MemoryEntry.module.css'), 'utf8')
    expect(cssSource).not.toContain('data-ds-dark-theme')
    const forward = cssSource.match(/companionTabSlideForward\s+(\d+)ms/u)
    const backward = cssSource.match(/companionTabSlideBackward\s+(\d+)ms/u)
    expect(Number(forward?.[1])).toBeLessThanOrEqual(150)
    expect(Number(backward?.[1])).toBeLessThanOrEqual(150)
    expect(cssSource).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.lazySkeleton[\s\S]*?animation:\s*none;/u)
  })

  it('folds long directory prefixes while keeping tooltip and copy-full-path intact', async () => {
    expect(formatCompactMemoryPath('C:\\Users\\demo\\.dsh\\avenlo\\memory')).toBe('…/avenlo/memory')
    expect(formatCompactMemoryPath('/Users/alice/projects/avenlo/dsh')).toBe('…/avenlo/dsh')
    expect(formatCompactMemoryPath('/projects/avenlo')).toBe('/projects/avenlo')
    expect(formatCompactMemoryPath('')).toBe('')

    const fullStoragePath = 'C:\\Users\\demo\\.dsh\\avenlo\\memory'
    const fullWorkspacePath = 'D:\\work\\orgs\\hapibit\\Avenlo'
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    const clipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    disposers.push(() => {
      if (clipboardDesc === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', clipboardDesc)
    })

    const form = createStaticForm({
      embeddingMode: 'bailian',
      bailianEmbedding: {
        region: 'beijing',
        model: 'text-embedding-v4',
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    })
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    const workspaces: WorkspaceView[] = [
      {
        workspaceId: 'ws-long' as WorkspaceView['workspaceId'],
        defaultEnvironmentId: 'env-1' as WorkspaceView['defaultEnvironmentId'],
        title: 'Avenlo Repo',
        path: fullWorkspacePath,
        sessionIds: [],
        createdAt: '2026-12-01',
        updatedAt: '2026-12-01',
      },
    ]

    function Harness() {
      const useEmbeddingSettings = <R,>(selector: (s: ReturnType<typeof binding.store.getSnapshot>) => R): R =>
        useSyncExternalStore(listener => binding.store.subscribe(listener), () => selector(binding.store.getSnapshot()))
      return (
        <MemorySettingsPage
          t={t as never}
          embedding={binding.actions}
          useEmbeddingSettings={useEmbeddingSettings}
          readStorageDir={async () => fullStoragePath}
          useWorkspaces={selector => selector({
            phase: 'ready',
            items: workspaces,
            archivedSessionIds: [],
            pinnedSessionIds: [],
            state: 'idle',
            error: null,
          })}
        />
      )
    }

    await act(async () => {
      render(<Harness />)
    })

    const storageNode = screen.getByTitle(fullStoragePath)
    expect(storageNode.textContent).toBe('…/avenlo/memory')
    expect(storageNode.getAttribute('data-full-path')).toBe(fullStoragePath)

    const workspaceNode = screen.getByTitle(fullWorkspacePath)
    expect(workspaceNode.textContent).toBe('…/hapibit/Avenlo')
    expect(workspaceNode.getAttribute('data-full-path')).toBe(fullWorkspacePath)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memoryStorageCopyPath }))
    })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(fullStoragePath)
  })
})
