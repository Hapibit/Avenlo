// @vitest-environment jsdom
import { act, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { CitationPreviewModal } from '../src/client/CitationPreviewModal.tsx'
import { KnowledgeEntry, KnowledgeSettings, zh } from '../src/client/index.ts'
import { LinkedFoldersSection } from '../src/client/LinkedFoldersSection.tsx'
import type { KnowledgeLibraryActions } from '../src/client/remote.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type EntryProps = ComponentProps<typeof KnowledgeEntry>
type WorkspaceState = Parameters<Parameters<EntryProps['useWorkspaces']>[0]>[0]
type SessionCatalogHook = PropsRuntime<'conversation.session.header.utilities'>['useSessions']

function formatZh(key: string, params?: Readonly<Record<string, unknown>>): string {
  const dictionary: Readonly<Record<string, string>> = zh
  let text = dictionary[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function sessionHook(sessionId: EntryProps['sessionId']): EntryProps['useSession'] {
  return selector => selector({
    sessionId,
    blank: false,
    running: false,
    pendingSubmissions: [],
    subagent: null,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    historyWasPartial: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    promptError: null,
    lastAgentError: null,
    promptAttempted: true,
    awaitingFirstTurn: false,
  })
}

function sessionCatalogHook(sessionId: EntryProps['sessionId'], cwd: string): SessionCatalogHook {
  return selector => selector({
    ids: [sessionId],
    byId: {
      [sessionId]: {
        id: sessionId,
        displayTitle: 'Restored Session',
        cwd,
        running: false,
        retainedBy: {},
        blank: false,
        updatedAt: 0,
      },
    },
    phase: 'ready',
    projectionsBySession: {},
  })
}

function workspacesFor(sessionId: EntryProps['sessionId'], path: string, id: string): WorkspaceState {
  return {
    items: [{
      workspaceId: brandString<WorkspaceId>(id),
      defaultEnvironmentId: brandString<EnvironmentId>(`env:${id}`),
      path,
      title: id,
      sessionIds: [sessionId],
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('LinkedFoldersSection and CitationPreviewModal UI', () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { root?.unmount() })
    root = null
    container?.remove()
    container = null
    document.body.replaceChildren()
  })

  it('links, resyncs, and unlinks arbitrary local folders cleanly in LinkedFoldersSection', async () => {
    const foldersState = ['D:\\Notes\\research']
    const listLinkedFolders = vi.fn(async () => [...foldersState])
    const linkLibraryFolder = vi.fn(async (_lib: string, nextPath: string) => {
      foldersState.push(nextPath)
      return [...foldersState]
    })
    const unlinkLibraryFolder = vi.fn(async (_lib: string, target: string) => {
      const idx = foldersState.indexOf(target)
      if (idx >= 0) foldersState.splice(idx, 1)
      return [...foldersState]
    })
    const onResync = vi.fn(async () => {})
    const onMutated = vi.fn()

    await act(async () => {
      root?.render(
        <LinkedFoldersSection
          libraryId="11111111-1111-4111-8111-111111111111"
          listLinkedFolders={listLinkedFolders}
          linkLibraryFolder={linkLibraryFolder}
          unlinkLibraryFolder={unlinkLibraryFolder}
          onResync={onResync}
          onMutated={onMutated}
          t={formatZh}
        />,
      )
    })

    expect(container?.querySelector('[data-avenlo-kb-watch-active]')).not.toBeNull()
    expect(container?.querySelectorAll('[data-avenlo-kb-folder-list] li')).toHaveLength(1)

    const input = container?.querySelector<HTMLInputElement>('[data-avenlo-kb-folder-input]')
    if (!input) throw new Error('expected folder input')
    await act(async () => { setInputValue(input, 'E:\\Arbitrary\\archive') })

    const addBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-folder-add]')
    await act(async () => { addBtn?.click() })
    expect(linkLibraryFolder).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', 'E:\\Arbitrary\\archive', expect.any(AbortSignal))
    expect(onMutated).toHaveBeenCalledTimes(1)
    expect(container?.querySelectorAll('[data-avenlo-kb-folder-list] li')).toHaveLength(2)

    const resyncBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-folder-resync]')
    await act(async () => { resyncBtn?.click() })
    expect(onResync).toHaveBeenCalledTimes(1)

    const unlinkButtons = container?.querySelectorAll<HTMLButtonElement>('[data-avenlo-kb-folder-unlink]') ?? []
    const unlinkBtn = Array.from(unlinkButtons).find(btn => btn.getAttribute('data-avenlo-kb-folder-unlink') === 'E:\\Arbitrary\\archive')
    await act(async () => { unlinkBtn?.click() })
    expect(unlinkLibraryFolder).toHaveBeenCalledTimes(1)
    expect(container?.querySelectorAll('[data-avenlo-kb-folder-list] li')).toHaveLength(1)
  })

  it('highlights exact quote span in <mark>, shows stale badge, and triggers 1-click re-sync', async () => {
    let callCount = 0
    const readCitationPreview = vi.fn(async () => {
      callCount += 1
      const isFirst = callCount === 1
      const excerpt = 'Prefix context. Exact cited clause lives here. Suffix context.'
      const highlightStart = excerpt.indexOf('Exact cited clause')
      const highlightEnd = highlightStart + 'Exact cited clause'.length
      return {
        found: true,
        path: '.avenlo/knowledge/notes.md',
        page: 2,
        startLine: 14,
        endLine: 15,
        excerpt,
        highlightStart,
        highlightEnd,
        stale: isFirst,
        currentSha256: isFirst ? 'b'.repeat(64) : 'a'.repeat(64),
      }
    })
    const onResync = vi.fn(async () => {})
    const onClose = vi.fn()

    await act(async () => {
      root?.render(
        <CitationPreviewModal
          request={{
            path: '.avenlo/knowledge/notes.md',
            quote: 'Exact cited clause',
            expectedSha256: 'a'.repeat(64),
          }}
          readCitationPreview={readCitationPreview}
          onResync={onResync}
          onClose={onClose}
          t={formatZh}
        />,
      )
    })

    const mark = container?.querySelector('[data-avenlo-kb-citation-mark]')
    expect(mark?.textContent).toBe('Exact cited clause')
    expect(container?.querySelector('[data-avenlo-kb-citation-location]')?.textContent).toContain('2')
    expect(container?.querySelector('[data-avenlo-kb-citation-location]')?.textContent).toContain('14–15')
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()

    const resyncBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-resync]')
    await act(async () => { resyncBtn?.click() })

    expect(onResync).toHaveBeenCalledTimes(1)
    expect(readCitationPreview).toHaveBeenCalledTimes(2)
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).not.toBeNull()
  })

  it('opens CitationPreviewModal from KnowledgeEntry search result hits', async () => {
    const sid = SessionId('sess-cit-preview')
    const workspacesStore = createSnapshotStore<WorkspaceState>(workspacesFor(sid, '/tmp/ws-cit', 'ws-cit'))
    const useWorkspaces: EntryProps['useWorkspaces'] = selector => selector(workspacesStore.getSnapshot())

    const readCitationPreview = vi.fn(async () => {
      const excerpt = 'Header text. Grounded quote highlight target. Footer.'
      const highlightStart = excerpt.indexOf('Grounded quote highlight target')
      return {
        found: true,
        path: '.avenlo/knowledge/guide.md',
        startLine: 9,
        endLine: 9,
        excerpt,
        highlightStart,
        highlightEnd: highlightStart + 'Grounded quote highlight target'.length,
        stale: false,
        currentSha256: 'c'.repeat(64),
      }
    })
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-cit',
      autoSynced: false,
      totalHits: 1,
      hits: [{
        path: '.avenlo/knowledge/guide.md',
        format: 'text' as const,
        sha256: 'c'.repeat(64),
        score: 0.92,
        snippet: 'Grounded quote highlight target',
        startLine: 9,
        endLine: 9,
      }],
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '/tmp/ws-cit',
      workspaceHash: 'hash',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-cit', workspaceHash: 'hash', added: [], updated: [], removed: [],
      unchangedCount: 1, ocrRequired: [], errors: [], skippedLargeFiles: 0,
      indexedFileCount: 1, indexedFiles: [], totalChunks: 2, syncedAt: '2026-01-01T00:00:00.000Z',
    }))

    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sid}
          useSession={sessionHook(sid)}
          useSessions={sessionCatalogHook(sid, '/tmp/ws-cit')}
          useWorkspaces={useWorkspaces}
          status={status}
          searchIndex={searchIndex}
          sync={sync}
          readCitationPreview={readCitationPreview}
          t={formatZh}
        />,
      )
    })

    const toggle = container?.querySelector<HTMLButtonElement>('[data-avenlo-knowledge-entry] button')
    await act(async () => { toggle?.click() })
    // Normal popover open stays uncluttered without debug search; external query navigation opens search.
    expect(document.body.querySelector<HTMLInputElement>('input[type="search"]')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
        detail: { sessionId: sid, open: true, query: 'Grounded quote' },
      }))
    })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector<HTMLInputElement>('input[type="search"]')).not.toBeNull()
    })
    const searchInput = document.body.querySelector<HTMLInputElement>('input[type="search"]')
    if (!searchInput) throw new Error('expected search input in popover')
    await act(async () => { setInputValue(searchInput, 'Grounded quote') })
    await act(async () => {
      searchInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    const previewBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-preview]')
    expect(previewBtn).not.toBeNull()
    await act(async () => { previewBtn?.click() })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector('[data-avenlo-kb-citation-mark]')).not.toBeNull()
    })
    const mark = document.body.querySelector('[data-avenlo-kb-citation-mark]')
    expect(mark?.textContent).toBe('Grounded quote highlight target')
  })

  it('lets users expand and use search directly from the header popover without externalSearchQuery and resets on close', async () => {
    const sid = SessionId('sess-direct-search')
    const workspacesStore = createSnapshotStore<WorkspaceState>(workspacesFor(sid, '/tmp/ws-direct', 'ws-direct'))
    const useWorkspaces: EntryProps['useWorkspaces'] = selector => selector(workspacesStore.getSnapshot())
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-direct',
      autoSynced: false,
      totalHits: 1,
      hits: [{
        path: '.avenlo/knowledge/notes.md',
        format: 'text' as const,
        score: 0.88,
        snippet: 'Direct header search hit',
        startLine: 3,
        endLine: 3,
      }],
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '/tmp/ws-direct',
      workspaceHash: 'direct-hash',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
    }))

    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sid}
          useSession={sessionHook(sid)}
          useSessions={sessionCatalogHook(sid, '/tmp/ws-direct')}
          useWorkspaces={useWorkspaces}
          status={status}
          searchIndex={searchIndex}
          sync={vi.fn()}
          t={formatZh}
        />,
      )
    })

    const capsule = container?.querySelector<HTMLButtonElement>('[data-avenlo-knowledge-entry] button')
    await act(async () => { capsule?.click() })
    const dialog = document.body.querySelector<HTMLDivElement>('[role="dialog"]')
    expect(dialog?.getAttribute('data-search-expanded')).toBeNull()
    expect(dialog?.querySelector('input[type="search"]')).toBeNull()

    const searchToggle = dialog?.querySelector<HTMLButtonElement>('[data-avenlo-kb-search-toggle]')
    expect(searchToggle).not.toBeNull()
    await act(async () => { searchToggle?.click() })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector<HTMLInputElement>('input[type="search"]')).not.toBeNull()
    })
    expect(dialog?.getAttribute('data-search-expanded')).toBe('true')

    const searchInput = document.body.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => { setInputValue(searchInput, 'Direct header') })
    await act(async () => {
      searchInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await vi.waitFor(() => {
      expect(searchIndex).toHaveBeenCalledTimes(1)
      expect(dialog?.textContent).toContain('Direct header search hit')
    })

    await act(async () => { capsule?.click() })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await act(async () => { capsule?.click() })
    const reopened = document.body.querySelector<HTMLDivElement>('[role="dialog"]')
    expect(reopened?.getAttribute('data-search-expanded')).toBeNull()
    expect(reopened?.querySelector('input[type="search"]')).toBeNull()
  })

  it('wires LinkedFoldersSection and CitationPreviewModal inside KnowledgeSettings for libraries', async () => {
    const libId = '11111111-1111-4111-8111-111111111111'
    const linked = ['D:\\Docs\\notes']
    const listLinkedFolders = vi.fn(async () => [...linked])
    const linkLibraryFolder = vi.fn(async (_id: string, p: string) => {
      linked.push(p)
      return [...linked]
    })
    const unlinkLibraryFolder = vi.fn(async (_id: string, p: string) => {
      const idx = linked.indexOf(p)
      if (idx >= 0) linked.splice(idx, 1)
      return [...linked]
    })
    const syncLibrary = vi.fn(async () => ({
      workspaceRoot: '', workspaceHash: libId, added: [], updated: [], removed: [], unchangedCount: 1,
      ocrRequired: [], errors: [], skippedLargeFiles: 0, indexedFileCount: 1, indexedFiles: [], totalChunks: 2,
      syncedAt: '2026-12-01T00:00:00.000Z',
    }))
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => [{
        id: libId, name: '任意目录库', fileCount: 1, indexedFileCount: 1, totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z', attachedWorkspaceIds: ['ws-s'], linkedFolders: [...linked],
      }]),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(async () => ({
        workspaceId: 'ws-s', mode: 'global' as const, attachedLibraryIds: [libId], defaultLibraryId: libId, libraries: [],
      })),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        raglite: true as const, workspaceRoot: '', workspaceHash: libId, indexedFileCount: 1,
        ocrRequiredFiles: [], errorFiles: [], skippedLargeFiles: 0, totalChunks: 2, lastSyncedAt: '2026-12-01T00:00:00.000Z',
      })),
      libraryFiles: vi.fn(async () => ({
        offset: 0, limit: 25, total: 0, undocumentedOversizedCount: 0, items: [],
      })),
      syncLibrary,
      searchLibrary: vi.fn(async () => ({
        workspaceRoot: '',
        autoSynced: false,
        totalHits: 1,
        hits: [{
          libraryId: libId,
          path: '.avenlo/knowledge/linked/abc/plan.md',
          format: 'text' as const,
          sha256: 'd'.repeat(64),
          score: 0.88,
          snippet: 'Verify arbitrary folder sync inside settings.',
          startLine: 5,
          endLine: 5,
        }],
      })),
      removeLibraryOriginal: vi.fn(),
      listLinkedFolders,
      linkLibraryFolder,
      unlinkLibraryFolder,
    }
    const readCitationPreview = vi.fn(async () => ({
      found: true,
      path: '.avenlo/knowledge/linked/abc/plan.md',
      startLine: 5,
      endLine: 5,
      excerpt: 'Title\nVerify arbitrary folder sync inside settings.\nEnd',
      highlightStart: 6,
      highlightEnd: 51,
      stale: true,
      currentSha256: 'e'.repeat(64),
    }))
    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: { embeddingMode: 'lexical' } satisfies KnowledgeProfileConfig,
      base: {},
      user: { embeddingMode: 'lexical' },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: l => profileStore.subscribe(l),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    const sid = SessionId('settings-s')

    await act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={s => s(sid)}
          useWorkspaces={s => s(workspacesFor(sid, '/repo/s', 'ws-s'))}
          libraries={libraries}
          workspaceStatus={vi.fn()}
          workspaceFiles={vi.fn()}
          uploadWorkspaceFile={vi.fn()}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          readCitationPreview={readCitationPreview}
          embedding={embedding.actions}
          useEmbeddingSettings={s => s(useSyncExternalStore(
            l => embedding.store.subscribe(l),
            () => embedding.store.getSnapshot(),
          ))}
        />,
      )
    })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(container?.querySelector('[data-avenlo-kb-linked-folders]')).not.toBeNull()
    })

    const searchInput = container?.querySelector<HTMLInputElement>('input[type="search"]')
    if (!searchInput) throw new Error('expected search input in settings')
    await act(async () => { setInputValue(searchInput, 'arbitrary folder') })
    await act(async () => { searchInput.form?.requestSubmit() })

    const previewBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-preview]')
    expect(previewBtn).not.toBeNull()
    await act(async () => { previewBtn?.click() })

    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-mark]')?.textContent).toBe(
      'Verify arbitrary folder sync inside settings.',
    )

    const resyncBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-resync]')
    await act(async () => { resyncBtn?.click() })
    expect(syncLibrary).toHaveBeenCalled()
  })

  it('clears prior verified/stale badges, location, and excerpt immediately when switching requests', async () => {
    let resolveSecond: ((value: {
      found: boolean
      path: string
      page?: number
      startLine?: number
      endLine?: number
      excerpt: string
      highlightStart: number
      highlightEnd: number
      stale: boolean
      currentSha256: string
    }) => void) | undefined
    const readCitationPreview = vi.fn((req: { readonly path: string }) => {
      if (req.path === '.avenlo/knowledge/first.md') {
        return Promise.resolve({
          found: true,
          path: req.path,
          page: 1,
          startLine: 2,
          endLine: 2,
          excerpt: 'Verified first quote.',
          highlightStart: 0,
          highlightEnd: 8,
          stale: false,
          currentSha256: 'a'.repeat(64),
        })
      }
      return new Promise<{
        found: boolean
        path: string
        page?: number
        startLine?: number
        endLine?: number
        excerpt: string
        highlightStart: number
        highlightEnd: number
        stale: boolean
        currentSha256: string
      }>((resolve) => {
        resolveSecond = resolve
      })
    })
    const onClose = vi.fn()

    await act(async () => {
      root?.render(
        <CitationPreviewModal
          request={{ path: '.avenlo/knowledge/first.md', quote: 'Verified', expectedSha256: 'a'.repeat(64) }}
          readCitationPreview={readCitationPreview}
          onClose={onClose}
          t={formatZh}
        />,
      )
    })
    expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).not.toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-location]')).not.toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-excerpt]')?.textContent).toBe('Verified first quote.')

    await act(async () => {
      root?.render(
        <CitationPreviewModal
          request={{ path: '.avenlo/knowledge/second.md', quote: 'Second', expectedSha256: 'b'.repeat(64) }}
          readCitationPreview={readCitationPreview}
          onClose={onClose}
          t={formatZh}
        />,
      )
    })
    expect(container?.querySelector('[role="status"]')?.textContent).toContain(zh.citationPreviewLoading)
    expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-location]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-excerpt]')).toBeNull()

    await act(async () => {
      resolveSecond?.({
        found: true,
        path: '.avenlo/knowledge/second.md',
        page: 3,
        startLine: 10,
        endLine: 11,
        excerpt: 'Second stale excerpt.',
        highlightStart: 0,
        highlightEnd: 6,
        stale: true,
        currentSha256: 'c'.repeat(64),
      })
    })
    expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-citation-excerpt]')?.textContent).toBe('Second stale excerpt.')
  })
})
