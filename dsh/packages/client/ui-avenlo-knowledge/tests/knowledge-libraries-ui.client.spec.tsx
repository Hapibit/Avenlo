// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { KnowledgeFileDetail, KnowledgeLibrarySummary, WorkspaceLibraryBinding } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { act, useSyncExternalStore, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeEntry, zh } from '../src/client/index.ts'
import { KnowledgeCitations } from '../src/client/KnowledgeCitations.tsx'
import { KnowledgeSettings } from '../src/client/KnowledgeSettingsPage.tsx'
import { KnowledgeUpload } from '../src/client/KnowledgeUpload.tsx'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import type { KnowledgeLibraryActions } from '../src/client/remote.ts'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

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

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('Knowledge UI library mounting & Package A UX enhancements', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
  })

  afterEach(async () => {
    if (root !== null) {
      await act(async () => { root?.unmount() })
      root = null
    }
    container.remove()
    globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
  })

  it('manages standalone libraries, binds multiple libraries, switches default target, and displays vector backfill status in KnowledgeSettings', async () => {
    const lib1Id = '11111111-1111-4111-8111-111111111111'
    const lib2Id = '22222222-2222-4222-8222-222222222222'
    const lib3Id = '33333333-3333-4333-8333-333333333333'
    const rev1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const rev2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const sha1 = '1'.repeat(64)
    const sha2 = '2'.repeat(64)

    let catalog: KnowledgeLibrarySummary[] = [
      {
        id: lib1Id,
        name: '核心规范库',
        fileCount: 2,
        indexedFileCount: 2,
        totalChunks: 5,
        lastSyncedAt: '2026-11-24T09:00:00.000Z',
        attachedWorkspaceIds: ['ws-alpha'],
      },
      {
        id: lib2Id,
        name: '算法笔记',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 3,
        lastSyncedAt: '2026-11-24T09:00:00.000Z',
        attachedWorkspaceIds: [],
      },
    ]
    let attachedIds = [lib1Id]
    let defaultId: string | null = lib1Id

    const filesByLib = new Map<string, readonly KnowledgeFileDetail[]>([
      [lib1Id, [
        {
          path: '.avenlo/knowledge/vec.md',
          format: 'text',
          size: 120,
          status: 'indexed',
          chunkCount: 3,
          sha256: sha1,
          revisionId: rev1,
          embeddingModelKey: 'local:http://127.0.0.1:11434/v1:bge-m3',
          libraryId: lib1Id,
          libraryName: '核心规范库',
        },
        {
          path: '.avenlo/knowledge/legacy.md',
          format: 'text',
          size: 80,
          status: 'indexed',
          chunkCount: 2,
          sha256: sha2,
          revisionId: rev2,
          libraryId: lib1Id,
          libraryName: '核心规范库',
        },
      ]],
      [lib2Id, []],
    ])

    const createLibrary = vi.fn(async (name: string) => {
      const next: KnowledgeLibrarySummary = {
        id: lib3Id, name, fileCount: 0, indexedFileCount: 0, totalChunks: 0, lastSyncedAt: null, attachedWorkspaceIds: [],
      }
      catalog = [...catalog, next]
      filesByLib.set(lib3Id, [])
      return next
    })
    const renameLibrary = vi.fn(async (libraryId: string, name: string) => {
      catalog = catalog.map(item => (item.id === libraryId ? { ...item, name } : item))
      const found = catalog.find(item => item.id === libraryId)
      assert(found)
      return found
    })
    const deleteLibrary = vi.fn(async (libraryId: string) => {
      catalog = catalog.filter(item => item.id !== libraryId)
      attachedIds = attachedIds.filter(id => id !== libraryId)
      if (defaultId === libraryId) defaultId = attachedIds[0] ?? null
    })
    const setWorkspaceLibraries = vi.fn(
      async (_wsId: string, nextAttached: readonly string[], nextDefault: string | null): Promise<WorkspaceLibraryBinding> => {
        attachedIds = [...nextAttached]
        defaultId = nextDefault
        return { workspaceId: 'ws-alpha', attachedLibraryIds: attachedIds, defaultLibraryId: defaultId, libraries: catalog }
      },
    )

    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => catalog),
      createLibrary,
      renameLibrary,
      deleteLibrary,
      workspaceLibraries: vi.fn(async (wsId: string) => ({
        workspaceId: wsId, attachedLibraryIds: attachedIds, defaultLibraryId: defaultId, libraries: catalog,
      })),
      setWorkspaceLibraries,
      libraryStatus: vi.fn(async (libraryId: string) => ({
        workspaceRoot: '',
        workspaceHash: 'hash-' + libraryId.slice(0, 8),
        indexedFileCount: filesByLib.get(libraryId)?.length ?? 0,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 5,
        lastSyncedAt: '2026-11-24T09:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async (libraryId: string) => {
        const items = filesByLib.get(libraryId) ?? []
        return { total: items.length, offset: 0, undocumentedOversizedCount: 0, items }
      }),
      syncLibrary: vi.fn(async () => ({
        workspaceRoot: '', workspaceHash: 'h', added: [], updated: [], removed: [], unchangedCount: 0, ocrRequired: [], errors: [],
        skippedLargeFiles: 0, indexedFileCount: 2, totalChunks: 5, syncedAt: '2026-11-24T09:05:00.000Z',
      })),
      searchLibrary: vi.fn(async () => ({ workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] })),
      removeLibraryOriginal: vi.fn(async () => {}),
    }

    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: { embeddingMode: 'local' } satisfies KnowledgeProfileConfig,
      base: {},
      user: { embeddingMode: 'local' },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    const sessionId = SessionId('settings-session')
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessionId)}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            libraries={libraries}
            workspaceStatus={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.fileVectorized)
      })
      const search = container.querySelector<HTMLInputElement>('input[type="search"]')
      const files = [...container.querySelectorAll('summary')].find(el => el.textContent?.includes(zh.fileDetails))
      const engines = [...container.querySelectorAll('summary')].find(el => el.textContent === zh.engineSectionHeading)
      assert(search && files && engines)
      const upload = container.querySelector('input[type="file"]')
      const diagnostics = search.closest('details')
      const diagnosticsSummary = diagnostics?.querySelector('summary')
      assert(upload && diagnostics && diagnosticsSummary)
      expect(upload.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(diagnostics.open).toBe(false)
      await act(async () => { diagnosticsSummary.click() })
      expect(diagnostics.open).toBe(true)
      expect(search.compareDocumentPosition(files) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(files.closest('details')?.open).toBe(false)
      expect(engines.closest('details')?.open).toBe(false)
      await setInputValue(search, 'needle')
      await act(async () => { search.form?.requestSubmit() })
      expect(vi.mocked(libraries.searchLibrary).mock.calls[0]?.slice(0, 2)).toEqual([lib1Id, 'needle'])
      await act(async () => { files.click() })
      expect(files.closest('details')?.open).toBe(true)
      // Vector badges + backfill banner for 1 lexical-only file in local vector mode.
      expect(container.textContent).toContain(zh.fileLexicalOnly)
      expect(container.textContent).toContain(formatZh('embeddingBackfillHint', { count: 1 }))

      // Verify no header subtitle and no duplicate attached-library hint when bound to a workspace.
      expect(container.querySelector('header p')).toBeNull()
      expect(container.textContent).toContain(zh.libraryGlobalHint)
      expect(container.textContent).toContain(zh.workspaceScopeSectionHint)
      expect(container.textContent?.split(zh.workspaceScopeSectionHint).length).toBe(2)

      // Toggle second library checkbox ON.
      const checkboxes = [...container.querySelectorAll<HTMLInputElement>('section[aria-label="' + zh.libraryAttachedTitle + '"] input[type="checkbox"]')]
      expect(checkboxes.length).toBeGreaterThanOrEqual(2)
      const scope = checkboxes[0]?.closest('details')
      const scopeSummary = scope?.querySelector('summary')
      assert(scope && scopeSummary)
      expect(scope.open).toBe(false)
      await act(async () => { scopeSummary.click() })
      expect(scope.open).toBe(true)
      const secondBox = checkboxes[1]
      assert(secondBox)
      await act(async () => { secondBox.click() })
      expect(setWorkspaceLibraries).toHaveBeenCalledWith('ws-alpha', [lib1Id, lib2Id], lib1Id, expect.anything())

      // Create new library -> rename -> delete (each mutation triggers exactly 1 shelf listLibraries reload).
      const listLibrariesMock = libraries.listLibraries
      const manage = [...container.querySelectorAll('button')].find(button => button.textContent === zh.librariesShelfTitle)
      const controls = container.querySelector<HTMLElement>('#knowledge-library-management')
      assert(manage && controls)
      expect(manage.getAttribute('aria-expanded')).toBe('false')
      expect(controls.hidden).toBe(true)
      await act(async () => { manage.click() })
      expect(manage.getAttribute('aria-expanded')).toBe('true')
      expect(controls.hidden).toBe(false)
      const callsBeforeMutations = vi.mocked(listLibrariesMock).mock.calls.length
      const newInput = container.querySelector<HTMLInputElement>(`input[placeholder="${zh.libraryNewPlaceholder}"]`)
      assert(newInput)
      await setInputValue(newInput, '新建测试库')
      const createBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.libraryCreateButton)
      assert(createBtn)
      await act(async () => { createBtn.click() })
      expect(createLibrary).toHaveBeenCalledWith('新建测试库', expect.anything())
      expect(container.querySelector('#knowledge-manage-library-select')?.textContent).toBe('新建测试库')
      expect(container.textContent).not.toContain('0 份文档')
      expect(container.textContent).not.toContain('已索引 0 个文档')
      expect(vi.mocked(listLibrariesMock)).toHaveBeenCalledTimes(callsBeforeMutations + 1)

      const renameBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.libraryRenameButton)
      assert(renameBtn)
      await act(async () => { renameBtn.click() })
      const renameInput = [...container.querySelectorAll<HTMLInputElement>('input[type="text"]')].find(el => el.value === '新建测试库')
      assert(renameInput)
      await setInputValue(renameInput, '重命名后库')
      const saveRenameBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.libraryRenameSave)
      assert(saveRenameBtn)
      await act(async () => { saveRenameBtn.click() })
      expect(renameLibrary).toHaveBeenCalledWith(lib3Id, '重命名后库', expect.anything())
      expect(vi.mocked(listLibrariesMock)).toHaveBeenCalledTimes(callsBeforeMutations + 2)

      const deleteBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.libraryDeleteButton)
      assert(deleteBtn)
      await act(async () => { deleteBtn.click() })
      const confirmDeleteBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.fileRemoveConfirm)
      assert(confirmDeleteBtn)
      await act(async () => { confirmDeleteBtn.click() })
      expect(deleteLibrary).toHaveBeenCalledWith(lib3Id, expect.anything())
      expect(vi.mocked(listLibrariesMock)).toHaveBeenCalledTimes(callsBeforeMutations + 3)
    } finally {
      embedding.dispose()
    }
  })

  it('renders global libraries and LibraryDetails at the top even with zero workspaces', async () => {
    const lib1Id = '11111111-1111-4111-8111-111111111111'
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => [{
        id: lib1Id,
        name: '全局共享库',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 2,
        lastSyncedAt: '2026-11-25T08:00:00.000Z',
        attachedWorkspaceIds: [],
      }]),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        workspaceRoot: '',
        workspaceHash: 'hash-' + lib1Id.slice(0, 8),
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 2,
        lastSyncedAt: '2026-11-25T08:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async () => ({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: '.avenlo/knowledge/shared.pdf',
          format: 'pdf' as const,
          size: 512,
          status: 'indexed' as const,
          chunkCount: 2,
          libraryId: lib1Id,
          libraryName: '全局共享库',
        }],
      })),
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }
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
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(undefined)}
            useWorkspaces={select => select({
              items: [],
              archivedSessionIds: [],
              pinnedSessionIds: [],
              state: 'idle',
              phase: 'ready',
              error: null,
            })}
            libraries={libraries}
            workspaceStatus={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/shared.pdf')
      })
      expect(container.querySelector('header p')).toBeNull()
      expect(container.textContent).toContain(zh.librariesShelfTitle)
      expect(container.textContent).toContain(zh.libraryGlobalHint)
      expect(container.textContent).toContain(zh.uploadHelp)
      expect(container.textContent).toContain(zh.workspaceScopeSectionHint)
      expect(container.querySelector('input[type="file"][aria-label="上传文档"]')).not.toBeNull()
      const shelfIndex = container.innerHTML.indexOf(zh.librariesShelfTitle)
      const uploadIndex = container.innerHTML.indexOf(zh.uploadTitle)
      const scopeIndex = container.innerHTML.indexOf(zh.workspaceScopeSectionTitle)
      expect(shelfIndex).toBeGreaterThan(-1)
      expect(uploadIndex).toBeGreaterThan(shelfIndex)
      expect(scopeIndex).toBeGreaterThan(uploadIndex)
    } finally {
      embedding.dispose()
    }
  })

  it('formats lastSyncedAt, runs quick upload, and toggles attached libraries inside KnowledgeEntry popover', async () => {
    const sessionId = SessionId('entry-libs')
    const rawIso = '2026-11-24T09:15:30.000Z'
    const lib1: KnowledgeLibrarySummary = {
      id: '11111111-1111-4111-8111-111111111111',
      name: '共享规则库',
      fileCount: 1,
      indexedFileCount: 1,
      totalChunks: 2,
      lastSyncedAt: rawIso,
      attachedWorkspaceIds: ['ws-alpha'],
    }
    const lib2: KnowledgeLibrarySummary = {
      id: '22222222-2222-4222-8222-222222222222',
      name: '项目手册',
      fileCount: 1,
      indexedFileCount: 1,
      totalChunks: 1,
      lastSyncedAt: rawIso,
      attachedWorkspaceIds: [],
    }
    const setWorkspaceLibraries = vi.fn(async (_wsId: string, attached: readonly string[], def: string | null) => ({
      workspaceId: 'ws-alpha', attachedLibraryIds: attached, defaultLibraryId: def, libraries: [lib1, lib2],
    }))
    const uploadWorkspaceFile = vi.fn().mockResolvedValue({ kind: 'saved', path: '.avenlo/knowledge/quick.md', fileStatus: 'indexed' })

    const wsStatus = vi.fn().mockResolvedValue({
      workspaceRoot: '/repo/alpha',
      workspaceHash: 'abc',
      indexedFileCount: 2,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 4,
      lastSyncedAt: rawIso,
      raglite: true as const,
    })

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, '/repo/alpha')}
          useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
          t={formatZh}
          status={vi.fn()}
          sync={vi.fn()}
          uploadWorkspaceFile={uploadWorkspaceFile}
          libraries={{
            workspaceLibraries: vi.fn().mockResolvedValue({
              workspaceId: 'ws-alpha', attachedLibraryIds: [lib1.id], defaultLibraryId: lib1.id, libraries: [lib1, lib2],
            }),
            setWorkspaceLibraries,
          }}
          workspaceActions={{ status: wsStatus, sync: vi.fn(), searchIndex: vi.fn() }}
        />,
      )
    })

    const capsuleBtn = container.querySelector<HTMLButtonElement>('button')
    assert(capsuleBtn)
    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      const dialog = document.body.querySelector('[role="dialog"]')
      expect(dialog?.textContent).toContain('项目手册')
    })

    const dialog = document.body.querySelector('[role="dialog"]')
    assert(dialog)
    // Should format timestamp instead of showing raw ISO 8601 UTC string.
    expect(dialog.textContent).not.toContain(rawIso)
    expect(dialog.textContent).toContain('最近同步：')
    expect(dialog.textContent).toContain(zh.quickUploadButton)
    expect(dialog.textContent).toContain(zh.quickLibrariesTitle)

    // Quick upload triggers uploadWorkspaceFile('ws-alpha', file, signal).
    const fileInput = dialog.querySelector<HTMLInputElement>('input[type="file"]')
    assert(fileInput)
    const testFile = new File(['hello'], 'quick.md', { type: 'text/markdown' })
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [testFile], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(1)
    expect(uploadWorkspaceFile.mock.calls[0]?.[0]).toBe('ws-alpha')
    expect(uploadWorkspaceFile.mock.calls[0]?.[1]).toBe(testFile)

    // Toggling second library calls setWorkspaceLibraries with both attached IDs.
    const libraryList = dialog.querySelector(`ul[aria-label="${zh.quickLibrariesTitle}"]`)
    assert(libraryList)
    const checkboxes = [...libraryList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(checkboxes).toHaveLength(2)
    const secondCheckbox = checkboxes[1]
    assert(secondCheckbox)
    await act(async () => { secondCheckbox.click() })
    expect(setWorkspaceLibraries).toHaveBeenCalledWith('ws-alpha', [lib1.id, lib2.id], lib1.id, expect.anything())
  })

  it('caches fetched PDF bytes across Prev/Next page turns and zooms without re-rendering PDF pages', async () => {
    const sha256 = 'a'.repeat(64)
    const revisionId = '11111111-1111-4111-8111-111111111111'
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([37, 80, 68, 70]), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    }))
    vi.stubGlobal('fetch', fetchSpy)
    const renderOriginal = vi.fn(async (_data: Uint8Array, _page: number, canvas: HTMLCanvasElement) => {
      canvas.width = 400
      return { width: 400, height: 600, numPages: 4 }
    })
    HTMLDialogElement.prototype.showModal = vi.fn()
    HTMLDialogElement.prototype.close = vi.fn()

    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeCitations
            t={formatZh}
            renderOriginal={renderOriginal}
            citations={[{ workspaceId: 'ws-alpha', path: '.avenlo/knowledge/spec.pdf', sha256, revisionId, page: 2, format: 'pdf' }]}
          />,
        )
      })
      const citeBtn = container.querySelector('button')
      assert(citeBtn)
      await act(async () => { citeBtn.click() })
      await vi.waitFor(() => {
        expect(renderOriginal).toHaveBeenCalledTimes(1)
      })
      const dialog = container.querySelector('dialog')
      assert(dialog)
      // Preserve first button as Close for keyboard/accessibility & existing test compatibility.
      expect(dialog.querySelector('button')?.textContent).toBe(zh.closeOriginal)
      expect(dialog.textContent).toContain('第 2 / 4 页')
      expect(fetchSpy).toHaveBeenCalledTimes(1)

      const nextBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfNextPage)
      assert(nextBtn)
      await act(async () => { nextBtn.click() })
      await vi.waitFor(() => {
        expect(renderOriginal).toHaveBeenCalledTimes(2)
      })
      // Fetch MUST NOT run a second time on page navigation.
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(renderOriginal.mock.calls[1]?.[1]).toBe(3)
      expect(dialog.textContent).toContain('第 3 / 4 页')

      const prevBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfPrevPage)
      assert(prevBtn)
      await act(async () => { prevBtn.click() })
      await vi.waitFor(() => {
        expect(renderOriginal).toHaveBeenCalledTimes(3)
      })
      expect(renderOriginal.mock.calls[2]?.[1]).toBe(2)

      // Zoom in changes canvas style width cleanly without re-calling renderOriginal or fetch.
      const zoomInBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfZoomIn)
      assert(zoomInBtn)
      await act(async () => { zoomInBtn.click() })
      const canvas = dialog.querySelector('canvas')
      assert(canvas)
      expect(canvas.style.width).toBe('500px')
      expect(dialog.textContent).toContain('125%')
      expect(renderOriginal).toHaveBeenCalledTimes(3)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('offers inline version overwrite on name conflict when current revision is known', async () => {
    const sha256 = 'c'.repeat(64)
    const revisionId = '33333333-3333-4333-8333-333333333333'
    const libId = '44444444-4444-4444-8444-444444444444'
    const uploadWorkspaceFile = vi.fn()
      .mockResolvedValueOnce({ kind: 'rejected', code: 'knowledge/name-conflict' })
      .mockResolvedValueOnce({ kind: 'saved', path: '.avenlo/knowledge/manual.pdf', fileStatus: 'indexed' })
    const onSettled = vi.fn()

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeUpload
          workspaceId={brandString<WorkspaceId>('ws-alpha')}
          libraryId={libId}
          uploadWorkspaceFile={uploadWorkspaceFile}
          resolveExistingFile={name => (name === 'manual.pdf' ? { sha256, revisionId } : undefined)}
          onSettled={onSettled}
          t={formatZh}
        />,
      )
    })

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')
    assert(fileInput)
    const file = new File(['pdf-bytes'], 'manual.pdf', { type: 'application/pdf' })
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(container.textContent).toContain(zh.uploadOverwriteButton)
    })

    const overwriteBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.uploadOverwriteButton)
    assert(overwriteBtn)
    await act(async () => { overwriteBtn.click() })
    await vi.waitFor(() => {
      expect(container.textContent).toContain(zh.uploadIndexed)
    })
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(2)
    expect(uploadWorkspaceFile.mock.calls[1]?.[4]).toEqual({ sha256, revisionId })
    expect(uploadWorkspaceFile.mock.calls[1]?.[5]).toBe(libId)
  })

  it('logs and surfaces non-abort errors from resolveExistingFile without swallowing overwrite lookup failures', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const uploadWorkspaceFile = vi.fn().mockResolvedValueOnce({ kind: 'rejected', code: 'knowledge/name-conflict' })
    const resolveExistingFile = vi.fn().mockRejectedValueOnce(new Error('network down'))

    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeUpload
            workspaceId={brandString<WorkspaceId>('ws-alpha')}
            uploadWorkspaceFile={uploadWorkspaceFile}
            resolveExistingFile={resolveExistingFile}
            onSettled={vi.fn()}
            t={formatZh}
          />,
        )
      })
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')
      assert(fileInput)
      const file = new File(['pdf-bytes'], 'conflict.pdf', { type: 'application/pdf' })
      await act(async () => {
        Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        const alertText = container.querySelector('[role="alert"]')?.textContent ?? ''
        expect(alertText).toContain(zh.errorNetwork)
        expect(alertText).not.toContain('network down')
      })
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain(zh.uploadNameConflict)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('treats AbortError from resolveExistingFile quietly as stopped', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const uploadWorkspaceFile = vi.fn().mockResolvedValueOnce({ kind: 'rejected', code: 'knowledge/name-conflict' })
    const resolveExistingFile = vi.fn().mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))

    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeUpload
            workspaceId={brandString<WorkspaceId>('ws-alpha')}
            uploadWorkspaceFile={uploadWorkspaceFile}
            resolveExistingFile={resolveExistingFile}
            onSettled={vi.fn()}
            t={formatZh}
          />,
        )
      })
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')
      assert(fileInput)
      const file = new File(['pdf-bytes'], 'conflict-abort.pdf', { type: 'application/pdf' })
      await act(async () => {
        Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.uploadStopped)
      })
      expect(warnSpy).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')).toBeNull()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('supports global mode in KnowledgeEntry, global KnowledgeTurnCitations, mixed upload feedback, and FileDetails page step-back', async () => {
    const libId = '55555555-5555-4555-8555-555555555555'
    const sessionId = SessionId('global-ui-sess')
    const emptyWorkspaces: WorkspaceState = {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }
    const uploadWorkspaceFile = vi.fn()
      .mockResolvedValueOnce({ kind: 'saved', path: '.avenlo/knowledge/good.md', fileStatus: 'indexed' })
      .mockRejectedValueOnce(new Error('upload failed'))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '',
      workspaceHash: 'global',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 3,
      lastSyncedAt: '2026-11-26T00:00:00.000Z',
      defaultLibraryId: libId,
      attachedLibraryIds: [libId],
      libraries: [{ id: libId, name: '全库资料', indexedFileCount: 1, totalChunks: 3 }],
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '',
      workspaceHash: 'global',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      totalChunks: 3,
      syncedAt: '2026-11-26T01:00:00.000Z',
    }))

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, '')}
          useWorkspaces={select => select(emptyWorkspaces)}
          t={formatZh}
          status={status}
          sync={sync}
          searchIndex={vi.fn(async () => ({ workspaceRoot: '', autoSynced: false, hits: [], totalHits: 0 }))}
          uploadWorkspaceFile={uploadWorkspaceFile}
        />,
      )
    })

    const capsuleBtn = container.querySelector<HTMLButtonElement>('button')
    assert(capsuleBtn)
    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(zh.globalScopeLine)
    })

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).not.toContain(zh.openWorkspaceHelp)
    expect(dialog.textContent).toContain(zh.quickGlobalLibrariesTitle)
    expect(dialog.textContent).toContain('全库资料')

    // Mixed batch upload reports explicit partial failure alert rather than uploadIndexed.
    const fileInput = dialog.querySelector<HTMLInputElement>('input[type="file"]')
    assert(fileInput)
    const file1 = new File(['ok'], 'good.md', { type: 'text/markdown' })
    const file2 = new File(['bad'], 'bad.md', { type: 'text/markdown' })
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [file1, file2], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain('部分导入成功：1 份成功，1 份失败')
    })
    expect(uploadWorkspaceFile).toHaveBeenCalledWith('', file1, expect.any(AbortSignal), undefined, undefined, libId)

    // Sync without watchStatus preserves raglite global mode!
    const syncBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent === zh.syncButton)
    assert(syncBtn)
    expect(syncBtn.disabled).toBe(false)
    await act(async () => { syncBtn.click() })
    await vi.waitFor(() => {
      expect(dialog.textContent).toContain(zh.globalScopeLine)
      expect(dialog.textContent).toContain('全库资料')
    })

    // FileDetails page step-back after deleting the sole file on page 2 (total drops 26 -> 25).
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
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    let page2Deleted = false
    const page1Items: KnowledgeFileDetail[] = Array.from({ length: 25 }, (_, i) => ({
      path: `.avenlo/knowledge/doc-${String(i).padStart(2, '0')}.md`,
      format: 'text',
      size: 10,
      status: 'indexed',
      chunkCount: 1,
      sha256: '1'.repeat(64),
      revisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      libraryId: libId,
    }))
    const page2Items: KnowledgeFileDetail[] = [{
      path: '.avenlo/knowledge/doc-25.md',
      format: 'text',
      size: 10,
      status: 'indexed',
      chunkCount: 1,
      sha256: '2'.repeat(64),
      revisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      libraryId: libId,
    }]
    const libraryFiles = vi.fn(async (offset: number) => {
      if (offset === 0) {
        return { total: page2Deleted ? 25 : 26, offset: 0, undocumentedOversizedCount: 0, items: page1Items }
      }
      return { total: page2Deleted ? 25 : 26, offset, undocumentedOversizedCount: 0, items: page2Deleted ? [] : page2Items }
    })
    const removeLibraryOriginal = vi.fn(async () => { page2Deleted = true })
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => [{
        id: libId, name: '分页测试库', fileCount: 26, indexedFileCount: 26, totalChunks: 26, lastSyncedAt: null, attachedWorkspaceIds: [],
      }]),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        raglite: true as const, workspaceRoot: '', workspaceHash: libId, indexedFileCount: 26,
        ocrRequiredFiles: [], errorFiles: [], skippedLargeFiles: 0, totalChunks: 26, lastSyncedAt: null,
      })),
      libraryFiles: (_id, offset) => libraryFiles(offset),
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal,
    }
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(undefined)}
            useWorkspaces={select => select(emptyWorkspaces)}
            libraries={libraries}
            workspaceStatus={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/doc-00.md')
      })
      const nextBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.nextPage)
      assert(nextBtn)
      await act(async () => { nextBtn.click() })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/doc-25.md')
      })
      const removeBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.fileRemove)
      assert(removeBtn)
      await act(async () => { removeBtn.click() })
      const confirmBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.fileRemoveConfirm)
      assert(confirmBtn)
      await act(async () => { confirmBtn.click() })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/doc-00.md')
      })
    } finally {
      embedding.dispose()
    }
  })

  it('hides embeddingBackfillHint for unauthorized Bailian workspaces, shows it when authorized, and avoids render-phase setState on workspace switch', async () => {
    const wsUnauth = 'ws-unauth' as WorkspaceId
    const wsAuth = 'ws-auth' as WorkspaceId
    const sessUnauth = SessionId('sess-unauth')
    const sessAuth = SessionId('sess-auth')
    const libId = '11111111-1111-1111-1111-111111111111'
    const allWorkspaces: WorkspaceState = {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
      items: [
        { workspaceId: wsUnauth, defaultEnvironmentId: brandString<EnvironmentId>('env:ws-unauth'), path: '/repo/unauth', title: 'Unauth Repo', sessionIds: [sessUnauth], createdAt: '', updatedAt: '' },
        { workspaceId: wsAuth, defaultEnvironmentId: brandString<EnvironmentId>('env:ws-auth'), path: '/repo/auth', title: 'Auth Repo', sessionIds: [sessAuth], createdAt: '', updatedAt: '' },
      ],
    }
    const missingVectorItem: KnowledgeFileDetail = {
      path: '.avenlo/knowledge/missing-vec.md',
      format: 'text',
      size: 128,
      chunkCount: 2,
      status: 'indexed',
      libraryId: libId,
    }
    const catalog: readonly KnowledgeLibrarySummary[] = [{
      id: libId,
      name: '共享资料库',
      fileCount: 1,
      indexedFileCount: 1,
      totalChunks: 2,
      lastSyncedAt: null,
      attachedWorkspaceIds: [wsUnauth, wsAuth],
    }]
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => catalog),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(async (workspaceId: string): Promise<WorkspaceLibraryBinding> => ({
        workspaceId: brandString<WorkspaceId>(workspaceId),
        attachedLibraryIds: [libId],
        defaultLibraryId: libId,
        libraries: catalog,
      })),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        raglite: true as const, workspaceRoot: '', workspaceHash: libId, indexedFileCount: 1,
        ocrRequiredFiles: [], errorFiles: [], skippedLargeFiles: 0, totalChunks: 2, lastSyncedAt: null,
      })),
      libraryFiles: vi.fn(async () => ({ total: 1, offset: 0, undocumentedOversizedCount: 0, items: [missingVectorItem] })),
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }
    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: {
        embeddingMode: 'bailian',
        bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: [wsAuth] },
      } satisfies KnowledgeProfileConfig,
      base: {},
      user: {
        embeddingMode: 'bailian',
        bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: [wsAuth] },
      },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    root = createRoot(container)
    try {
      let activeSession = sessUnauth
      const renderForSession = async (nextSession: SessionId) => {
        activeSession = nextSession
        await act(async () => {
          root?.render(
            <KnowledgeSettings
              t={formatZh}
              useSettingsSession={select => select(activeSession)}
              useWorkspaces={select => select(allWorkspaces)}
              libraries={libraries}
              workspaceStatus={vi.fn()}
              workspaceFiles={vi.fn()}
              uploadWorkspaceFile={vi.fn()}
              syncWorkspace={vi.fn()}
              searchWorkspaceIndex={vi.fn()}
              embedding={embedding.actions}
              useEmbeddingSettings={selector => selector(useSyncExternalStore(
                listener => embedding.store.subscribe(listener),
                () => embedding.store.getSnapshot(),
              ))}
            />,
          )
        })
      }

      await renderForSession(sessUnauth)
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/missing-vec.md')
      })
      const backfillHint = formatZh('embeddingBackfillHint', { count: 1 })
      expect(container.textContent).not.toContain(backfillHint)

      await renderForSession(sessAuth)
      await vi.waitFor(() => {
        expect(container.textContent).toContain(backfillHint)
      })
      const renderPhaseErrors = errorSpy.mock.calls.filter(call =>
        call.some(arg => typeof arg === 'string'
          && (arg.includes('Cannot update a component') || arg.includes('setState'))),
      )
      expect(renderPhaseErrors).toHaveLength(0)
    } finally {
      errorSpy.mockRestore()
      embedding.dispose()
    }
  })

  it('clarifies global library fallback copy, dangerButton on file remove, disabled button hints, and narrow capsule a11y', async () => {
    const libId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const catalog: KnowledgeLibrarySummary[] = [
      { id: libId, name: '通用资料库', fileCount: 2, indexedFileCount: 2, totalChunks: 8, lastSyncedAt: null, attachedWorkspaceIds: [] },
    ]
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => catalog),
      createLibrary: vi.fn(async () => catalog[0]!),
      renameLibrary: vi.fn(async () => catalog[0]!),
      deleteLibrary: vi.fn(async () => {}),
      workspaceLibraries: vi.fn(async (wsId: string): Promise<WorkspaceLibraryBinding> => ({
        workspaceId: wsId,
        attachedLibraryIds: [],
        defaultLibraryId: null,
        libraries: catalog,
      })),
      setWorkspaceLibraries: vi.fn(async (wsId: string): Promise<WorkspaceLibraryBinding> => ({
        workspaceId: wsId,
        attachedLibraryIds: [],
        defaultLibraryId: null,
        libraries: catalog,
      })),
      libraryStatus: vi.fn(async () => ({
        workspaceRoot: '',
        workspaceHash: 'hash-global',
        indexedFileCount: 2,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 8,
        lastSyncedAt: '2026-11-24T09:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async () => ({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: '.avenlo/knowledge/notes.md',
          format: 'text' as const,
          size: 64,
          status: 'indexed' as const,
          chunkCount: 4,
          sha256: 'a'.repeat(64),
          revisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          libraryId: libId,
          libraryName: '通用资料库',
        }],
      })),
      syncLibrary: vi.fn(async () => ({
        workspaceRoot: '', workspaceHash: 'h', added: [], updated: [], removed: [], unchangedCount: 0, ocrRequired: [], errors: [],
        skippedLargeFiles: 0, indexedFileCount: 2, totalChunks: 8, syncedAt: '2026-11-24T09:05:00.000Z',
      })),
      searchLibrary: vi.fn(async () => ({ workspaceRoot: '', autoSynced: false, totalHits: 0, hits: [] })),
      removeLibraryOriginal: vi.fn(async () => {}),
    }

    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: { embeddingMode: 'local' } satisfies KnowledgeProfileConfig,
      base: {},
      user: { embeddingMode: 'local' },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    const sessionId = SessionId('settings-global-scope')
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessionId)}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            libraries={libraries}
            workspaceStatus={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/notes.md')
      })

      // 1. Global fallback scope copy when catalog is non-empty and workspace has no explicit subset
      expect(container.textContent).toContain(zh.libraryNoneAttached)
      expect(container.textContent).not.toContain('尚未挂载任何资料库')

      // 2. Disabled buttons carry clear explanatory titles
      const createLibBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.libraryCreateButton)
      expect(createLibBtn?.disabled).toBe(true)
      expect(createLibBtn?.getAttribute('title')).toBe(zh.libraryCreateDisabledHint)

      const saveEmbeddingBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.embeddingSave)
      expect(saveEmbeddingBtn?.disabled).toBe(true)
      expect(saveEmbeddingBtn?.getAttribute('title')).toBe(zh.settingsSaveInvalidHint)

      // 3. Remove & confirm-remove file buttons apply dangerButton styling
      const removeBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.fileRemove)
      assert(removeBtn)
      expect(removeBtn.className).toContain('dangerButton')
      await act(async () => { removeBtn.click() })
      const confirmRemoveBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.fileRemoveConfirm)
      assert(confirmRemoveBtn)
      expect(confirmRemoveBtn.className).toContain('dangerButton')

      // 4. KnowledgeEntry narrow capsule trigger preserves indexed count in aria-label & title, and global upload shows global copy
      const uploadFile = vi.fn().mockResolvedValue({
        kind: 'saved' as const,
        path: '.avenlo/knowledge/guide.md',
        fileStatus: 'indexed' as const,
      })
      const entryStatus = vi.fn(async () => ({
        workspaceRoot: '/repo/alpha',
        workspaceHash: 'hash-ws',
        indexedFileCount: 2,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 8,
        lastSyncedAt: '2026-11-24T09:00:00.000Z',
        raglite: true as const,
      }))
      await act(async () => {
        root?.render(
          <KnowledgeEntry
            sessionId={sessionId}
            t={formatZh}
            useSession={sessionHook(sessionId)}
            useSessions={sessionCatalogHook(sessionId, '/repo/alpha')}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            status={entryStatus}
            sync={vi.fn()}
            libraries={libraries}
            workspaceActions={{ status: entryStatus, sync: vi.fn(), searchIndex: vi.fn() }}
            uploadWorkspaceFile={uploadFile}
          />,
        )
      })
      const trigger = container.querySelector<HTMLButtonElement>('button')
      assert(trigger)
      await vi.waitFor(() => {
        expect(trigger.getAttribute('aria-label')).toBe(formatZh('capsuleAriaIndexed', { count: 2 }))
      })
      expect(trigger.getAttribute('title')).toBe(formatZh('capsuleTitleIndexed', { count: 2 }))

      await act(async () => { trigger.click() })
      await vi.waitFor(() => {
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
      })
      const fileInput = document.body.querySelector<HTMLInputElement>('[role="dialog"] input[type="file"]')
      assert(fileInput)
      const file = new File(['hello'], 'guide.md', { type: 'text/markdown' })
      Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] })
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await vi.waitFor(() => {
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(zh.uploadIndexedGlobal)
      })
    } finally {
      embedding.dispose()
    }
  })

  it('degrades to WorkspaceSelection on structured knowledge/libraries-unsupported error and recovers on reset or engine change', async () => {
    const libId = '11111111-1111-4111-8111-111111111111'
    const sessionId = SessionId('unsupported-backend-session')
    const unsupportedError = new RemoteError('knowledge/libraries-unsupported', 'Codfish backend does not support libraries', {})
    const catalog: readonly KnowledgeLibrarySummary[] = [{
      id: libId,
      name: '恢复后的资料库',
      fileCount: 1,
      indexedFileCount: 1,
      totalChunks: 2,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      attachedWorkspaceIds: ['ws-alpha'],
    }]

    let supported = false
    const resetListeners = new Set<() => void>()
    const subscribeReset = (listener: () => void) => {
      resetListeners.add(listener)
      return () => { resetListeners.delete(listener) }
    }
    const workspaceStatus = vi.fn(async () => ({
      workspaceRoot: '/repo/alpha',
      workspaceHash: 'codfish-hash',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
    }))
    const workspaceFiles = vi.fn(async () => ({
      total: 1,
      offset: 0,
      undocumentedOversizedCount: 0,
      items: [{
        path: 'codfish-fallback.md',
        format: 'text' as const,
        size: 64,
        status: 'indexed' as const,
        chunkCount: 2,
      }],
    }))
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => {
        if (!supported) throw unsupportedError
        return catalog
      }),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(async (wsId: string): Promise<WorkspaceLibraryBinding> => {
        if (!supported) throw unsupportedError
        return { workspaceId: wsId, attachedLibraryIds: [libId], defaultLibraryId: libId, libraries: catalog }
      }),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        workspaceRoot: '',
        workspaceHash: 'raglite-hash',
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async () => ({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: '.avenlo/knowledge/recovered.md',
          format: 'text' as const,
          size: 48,
          status: 'indexed' as const,
          chunkCount: 2,
          libraryId: libId,
          libraryName: '恢复后的资料库',
        }],
      })),
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }

    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: {
        embeddingMode: 'lexical',
        ragflow: { endpoint: 'http://127.0.0.1:9380', workspaceDatasets: { 'ws-alpha': 'ds-alpha' } },
      } satisfies KnowledgeProfileConfig,
      base: {},
      user: { embeddingMode: 'lexical' },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn(async () => {
        const snap = profileStore.getSnapshot()
        profileStore.set({ ...snap, revision: (snap.revision ?? 0) + 1 })
        return true
      }),
      set: vi.fn(),
      unset: vi.fn(),
    }
    let ragflowConnActive = false
    const ragflow = {
      profile,
      connection: vi.fn(async () => ({
        active: ragflowConnActive,
        endpoint: 'http://127.0.0.1:9380',
        keyConfigured: true,
      })),
      setKey: vi.fn(async () => true),
      create: vi.fn(async () => 'ds-new'),
    }
    const embedding = createEmbeddingSettings(profile)
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessionId)}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            libraries={libraries}
            ragflow={ragflow}
            subscribeReset={subscribeReset}
            workspaceStatus={workspaceStatus}
            workspaceFiles={workspaceFiles}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('codfish-fallback.md')
      })
      expect(workspaceStatus).toHaveBeenCalledWith('ws-alpha', expect.any(AbortSignal))
      expect(container.textContent).not.toContain(zh.librariesShelfTitle)

      // 1. Recovery via subscribeReset once backend switches to RAGLite.
      supported = true
      await act(async () => {
        for (const listener of resetListeners) listener()
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.librariesShelfTitle)
        expect(container.textContent).toContain('.avenlo/knowledge/recovered.md')
      })

      // 2. Recovery via engine settings change (onBackendChanged from RagflowSettings) while degraded in WorkspaceSelection.
      supported = false
      ragflowConnActive = true
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessionId)}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            libraries={libraries}
            ragflow={{ ...ragflow }}
            subscribeReset={subscribeReset}
            workspaceStatus={workspaceStatus}
            workspaceFiles={workspaceFiles}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.ragflowDisableButton)
      })
      supported = true
      ragflowConnActive = false
      const disableBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowDisableButton)
      assert(disableBtn)
      await act(async () => { disableBtn.click() })
      const confirmDisableBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowDisableConfirm)
      assert(confirmDisableBtn)
      await act(async () => { confirmDisableBtn.click() })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.librariesShelfTitle)
        expect(container.textContent).toContain('.avenlo/knowledge/recovered.md')
      })
    } finally {
      embedding.dispose()
    }
  })

  it('defers shelf listLibraries until workspaceLibraries resolves so listLibraries[0] never hijacks defaultLibraryId', async () => {
    const firstLibId = '11111111-1111-4111-8111-111111111111'
    const defaultLibId = '22222222-2222-4222-8222-222222222222'
    const sessionId = SessionId('defer-shelf-session')
    const catalog: readonly KnowledgeLibrarySummary[] = [
      {
        id: firstLibId,
        name: '全局第一库',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 1,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        attachedWorkspaceIds: [],
      },
      {
        id: defaultLibId,
        name: '工作区默认库',
        fileCount: 2,
        indexedFileCount: 2,
        totalChunks: 4,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        attachedWorkspaceIds: ['ws-alpha'],
      },
    ]

    const bindingDeferred = Promise.withResolvers<WorkspaceLibraryBinding>()
    const listLibraries = vi.fn(async () => catalog)
    const workspaceLibraries = vi.fn(() => bindingDeferred.promise)
    const libraryStatus = vi.fn(async (libraryId: string) => ({
      workspaceRoot: '',
      workspaceHash: 'hash-' + libraryId.slice(0, 8),
      indexedFileCount: libraryId === defaultLibId ? 2 : 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: libraryId === defaultLibId ? 4 : 1,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      raglite: true as const,
    }))
    const libraryFiles = vi.fn(async (libraryId: string) => ({
      total: 1,
      offset: 0,
      undocumentedOversizedCount: 0,
      items: [{
        path: libraryId === defaultLibId ? '.avenlo/knowledge/default-doc.md' : '.avenlo/knowledge/first-doc.md',
        format: 'text' as const,
        size: 32,
        status: 'indexed' as const,
        chunkCount: 1,
        libraryId,
      }],
    }))
    const libraries: KnowledgeLibraryActions = {
      listLibraries,
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries,
      setWorkspaceLibraries: vi.fn(),
      libraryStatus,
      libraryFiles,
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }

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
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    const pendingWorkspaces: WorkspaceState = {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'pending',
      error: null,
    }
    const readyWorkspaces = workspacesFor(sessionId, '/repo/alpha', 'ws-alpha')
    root = createRoot(container)
    const renderWith = (wsState: WorkspaceState) => act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={select => select(sessionId)}
          useWorkspaces={select => select(wsState)}
          libraries={libraries}
          workspaceStatus={vi.fn()}
          workspaceFiles={vi.fn()}
          uploadWorkspaceFile={vi.fn()}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          embedding={embedding.actions}
          useEmbeddingSettings={selector => selector(useSyncExternalStore(
            listener => embedding.store.subscribe(listener),
            () => embedding.store.getSnapshot(),
          ))}
        />,
      )
    })

    try {
      // Phase 1: workspaces still loading -> shelf MUST NOT call listLibraries yet.
      await renderWith(pendingWorkspaces)
      expect(listLibraries).not.toHaveBeenCalled()
      expect(workspaceLibraries).not.toHaveBeenCalled()

      // Phase 2: workspaces ready -> synchronously derives effectiveWorkspaceId without 1-frame lag, still defers listLibraries.
      await renderWith(readyWorkspaces)
      expect(workspaceLibraries).toHaveBeenCalledWith('ws-alpha', expect.any(AbortSignal))
      expect(listLibraries).not.toHaveBeenCalled()

      // Phase 3: workspaceLibraries resolves with defaultLibraryId !== listLibraries[0].id -> shelf unlocks and keeps defaultLibraryId.
      await act(async () => {
        bindingDeferred.resolve({
          workspaceId: 'ws-alpha',
          attachedLibraryIds: [defaultLibId],
          defaultLibraryId: defaultLibId,
          libraries: catalog,
        })
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/default-doc.md')
      })
      expect(listLibraries).toHaveBeenCalledTimes(1)
      const manageSelect = container.querySelector<HTMLButtonElement>('#knowledge-manage-library-select')
      assert(manageSelect)
      expect(manageSelect.getAttribute('data-selected-value')).toBe(defaultLibId)
      expect(libraryStatus).toHaveBeenCalledWith(defaultLibId, expect.any(AbortSignal))
      expect(libraryStatus).not.toHaveBeenCalledWith(firstLibId, expect.any(AbortSignal))
    } finally {
      embedding.dispose()
    }
  })

  it('unlocks global shelf on workspaceLibraries network error and restores binding via explicit retry button', async () => {
    const lib1Id = '11111111-1111-4111-8111-111111111111'
    const lib2Id = '22222222-2222-4222-8222-222222222222'
    const sessionId = SessionId('binding-retry-session')
    const catalog: readonly KnowledgeLibrarySummary[] = [
      {
        id: lib1Id,
        name: '共享文档库',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        attachedWorkspaceIds: [],
      },
      {
        id: lib2Id,
        name: '专项知识库',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 3,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        attachedWorkspaceIds: ['ws-alpha'],
      },
    ]

    const listLibraries = vi.fn(async () => catalog)
    const workspaceLibraries = vi.fn<KnowledgeLibraryActions['workspaceLibraries']>()
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({
        workspaceId: 'ws-alpha',
        attachedLibraryIds: [lib2Id],
        defaultLibraryId: lib2Id,
        libraries: catalog,
      })
    const libraries: KnowledgeLibraryActions = {
      listLibraries,
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries,
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        workspaceRoot: '',
        workspaceHash: 'hash-global',
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async () => ({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: '.avenlo/knowledge/global-shelf.md',
          format: 'text' as const,
          size: 40,
          status: 'indexed' as const,
          chunkCount: 2,
          libraryId: lib1Id,
        }],
      })),
      syncLibrary: vi.fn(),
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }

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
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn().mockResolvedValue(true),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const embedding = createEmbeddingSettings(profile)
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessionId)}
            useWorkspaces={select => select(workspacesFor(sessionId, '/repo/alpha', 'ws-alpha'))}
            libraries={libraries}
            workspaceStatus={vi.fn()}
            workspaceFiles={vi.fn()}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      // Network failure unlocks shelf so global library remains accessible while showing retry button in binding card.
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/global-shelf.md')
      })
      expect(listLibraries).toHaveBeenCalledTimes(1)
      expect(workspaceLibraries).toHaveBeenCalledTimes(1)
      const bindingSection = container.querySelector(`section[aria-label="${zh.libraryAttachedTitle}"]`)
      assert(bindingSection)
      const bindingAlertText = bindingSection.querySelector('[role="alert"]')?.textContent ?? ''
      expect(bindingAlertText).toContain(zh.errorNetwork)
      expect(bindingAlertText).not.toContain('Failed to fetch')
      const retryBtn = [...bindingSection.querySelectorAll('button')].find(btn => btn.textContent === zh.retryStatus)
      assert(retryBtn)

      // Clicking retry restores workspace binding cleanly.
      await act(async () => { retryBtn.click() })
      await vi.waitFor(() => {
        expect(bindingSection.querySelector('[role="alert"]')).toBeNull()
        expect(bindingSection.querySelector('#knowledge-default-library-select')?.getAttribute('data-selected-value')).toBe(lib2Id)
      })
      expect(workspaceLibraries).toHaveBeenCalledTimes(2)
    } finally {
      embedding.dispose()
    }
  })

  it('keeps controlled workspace identity unified across WorkspaceScopeSection remounts (ragflowActive toggle and reset)', async () => {
    const wsAlpha = brandString<WorkspaceId>('ws-alpha')
    const wsBeta = brandString<WorkspaceId>('ws-beta')
    const sessAlpha = SessionId('sess-alpha-controlled')
    const libId = '11111111-1111-4111-8111-111111111111'
    const twoWorkspaces: WorkspaceState = {
      items: [
        { workspaceId: wsAlpha, defaultEnvironmentId: brandString<EnvironmentId>('env:ws-alpha'), path: '/repo/alpha', title: 'Alpha Repo', sessionIds: [sessAlpha], createdAt: '', updatedAt: '' },
        { workspaceId: wsBeta, defaultEnvironmentId: brandString<EnvironmentId>('env:ws-beta'), path: '/repo/beta', title: 'Beta Repo', sessionIds: [], createdAt: '', updatedAt: '' },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }
    const catalog: readonly KnowledgeLibrarySummary[] = [{
      id: libId,
      name: '共享规范库',
      fileCount: 1,
      indexedFileCount: 1,
      totalChunks: 2,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      attachedWorkspaceIds: [wsAlpha, wsBeta],
    }]
    const resetListeners = new Set<() => void>()
    const subscribeReset = (listener: () => void) => {
      resetListeners.add(listener)
      return () => { resetListeners.delete(listener) }
    }
    const syncLibrary = vi.fn(async () => ({
      workspaceRoot: '',
      workspaceHash: 'h',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      totalChunks: 2,
      syncedAt: '2026-12-01T01:00:00.000Z',
    }))
    const workspaceLibraries = vi.fn(async (wsId: string): Promise<WorkspaceLibraryBinding> => ({
      workspaceId: wsId,
      attachedLibraryIds: [libId],
      defaultLibraryId: libId,
      libraries: catalog,
    }))
    const workspaceStatus = vi.fn(async (wsId: string) => ({
      workspaceRoot: wsId === wsBeta ? '/repo/beta' : '/repo/alpha',
      workspaceHash: `hash-${wsId}`,
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
    }))
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => catalog),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries,
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        workspaceRoot: '',
        workspaceHash: 'hash-lib',
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        raglite: true as const,
      })),
      libraryFiles: vi.fn(async () => ({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: '.avenlo/knowledge/shared-doc.md',
          format: 'text' as const,
          size: 48,
          status: 'indexed' as const,
          chunkCount: 2,
          libraryId: libId,
        }],
      })),
      syncLibrary,
      searchLibrary: vi.fn(),
      removeLibraryOriginal: vi.fn(),
    }

    // Only ws-beta is Bailian-authorized, so embeddingBackfillHint proves LibraryDetails tracks ws-beta.
    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: {
        embeddingMode: 'bailian',
        bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: [wsBeta] },
        ragflow: {
          endpoint: 'http://127.0.0.1:9380',
          workspaceDatasets: { [wsAlpha]: 'ds-alpha', [wsBeta]: 'ds-beta' },
        },
      } satisfies KnowledgeProfileConfig,
      base: {},
      user: {
        embeddingMode: 'bailian',
        bailianEmbedding: { region: 'beijing', model: 'text-embedding-v4', workspaceIds: [wsBeta] },
      },
      writable: true,
      revision: 1,
    })
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate: vi.fn(async () => {
        const snap = profileStore.getSnapshot()
        profileStore.set({ ...snap, revision: (snap.revision ?? 0) + 1 })
        return true
      }),
      set: vi.fn(),
      unset: vi.fn(),
    }
    const ragflow = {
      profile,
      connection: vi.fn(async () => ({
        active: true,
        endpoint: 'http://127.0.0.1:9380',
        keyConfigured: true,
      })),
      setKey: vi.fn(async () => true),
      create: vi.fn(async () => 'ds-created'),
    }
    const embedding = createEmbeddingSettings(profile)
    const backfillHint = formatZh('embeddingBackfillHint', { count: 1 })
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={select => select(sessAlpha)}
            useWorkspaces={select => select(twoWorkspaces)}
            libraries={libraries}
            ragflow={ragflow}
            subscribeReset={subscribeReset}
            workspaceStatus={workspaceStatus}
            workspaceFiles={vi.fn(async () => ({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] }))}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={vi.fn()}
            embedding={embedding.actions}
            useEmbeddingSettings={selector => selector(useSyncExternalStore(
              listener => embedding.store.subscribe(listener),
              () => embedding.store.getSnapshot(),
            ))}
          />,
        )
      })
      // Disable active RAGFlow once so WorkspaceScopeSection mounts and reconnect button stays available.
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.ragflowDisableButton)
      })
      const clickButton = async (label: string) => {
        const btn = [...container.querySelectorAll('button')].find(item => item.textContent === label)
        assert(btn, `Expected button "${label}"`)
        await act(async () => { btn.click() })
      }
      await clickButton(zh.ragflowDisableButton)
      await clickButton(zh.ragflowDisableConfirm)
      await vi.waitFor(() => {
        expect(container.textContent).toContain('.avenlo/knowledge/shared-doc.md')
      })
      expect(container.querySelector('#knowledge-workspace-select')?.getAttribute('data-selected-value')).toBe(wsAlpha)
      expect(container.textContent).not.toContain(backfillHint)

      // Switch workspace dropdown from ws-alpha -> ws-beta.
      const wsSelect = container.querySelector<HTMLButtonElement>('#knowledge-workspace-select')
      assert(wsSelect)
      await act(async () => { wsSelect.click() })
      const betaOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find(item => item.textContent?.trim() === 'Beta Repo')
      assert(betaOption)
      await act(async () => { betaOption.click() })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(backfillHint)
      })
      expect(container.querySelector('#knowledge-workspace-select')?.getAttribute('data-selected-value')).toBe(wsBeta)

      // Unmount WorkspaceScopeSection via ragflowActive = true (Reconnect RAGFlow).
      await clickButton(zh.ragflowReconnectButton)
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.ragflowDisableButton)
      })
      expect(container.querySelector('#knowledge-workspace-select')?.getAttribute('data-selected-value')).toBe(wsBeta)
      expect(workspaceStatus).toHaveBeenLastCalledWith(wsBeta, expect.any(AbortSignal))
      const ragflowSection = container.querySelector(`section[aria-label="${zh.ragflowTitle}"]`)
      assert(ragflowSection)
      const ragflowDatasetInput = ragflowSection.querySelector<HTMLInputElement>('input[type="text"]')
      expect(ragflowDatasetInput?.value).toBe('ds-beta')

      // Remount WorkspaceScopeSection via ragflowActive = false (Disable RAGFlow again).
      workspaceLibraries.mockClear()
      await clickButton(zh.ragflowDisableButton)
      await clickButton(zh.ragflowDisableConfirm)
      await vi.waitFor(() => {
        expect(container.textContent).toContain(zh.librariesShelfTitle)
        expect(container.textContent).toContain(backfillHint)
      })
      expect(container.querySelector('#knowledge-workspace-select')?.getAttribute('data-selected-value')).toBe(wsBeta)
      expect(workspaceLibraries).toHaveBeenCalledWith(wsBeta, expect.any(AbortSignal))
      expect(workspaceLibraries).not.toHaveBeenCalledWith(wsAlpha, expect.any(AbortSignal))

      // Trigger reset and verify LibraryDetails sync + workspace selector still stay bound to ws-beta.
      await act(async () => {
        for (const listener of resetListeners) listener()
      })
      await vi.waitFor(() => {
        expect(container.textContent).toContain(backfillHint)
      })
      expect(container.querySelector('#knowledge-workspace-select')?.getAttribute('data-selected-value')).toBe(wsBeta)
      await clickButton(zh.syncButton)
      expect(syncLibrary).toHaveBeenCalledWith(libId, wsBeta, expect.any(AbortSignal))
    } finally {
      embedding.dispose()
    }
  })

  it('shows error overflow count with settings button when errorFiles > 10 and global libraries settings entry', async () => {
    const sessionId = SessionId('sess-kb-overflow')
    const libId = 'lib-global-overflow'
    const openSettings = vi.fn()
    const errorFiles = Array.from({ length: 13 }, (_, idx) => ({
      path: `broken/file-${idx + 1}.pdf`,
      diagnostic: `parse failure ${idx + 1}`,
    }))
    const emptyWorkspaces: WorkspaceState = {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '',
      workspaceHash: 'global',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles,
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
      defaultLibraryId: libId,
      attachedLibraryIds: [libId],
      libraries: [{ id: libId, name: '全库资料', indexedFileCount: 1, totalChunks: 2 }],
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '',
      workspaceHash: 'global',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      errors: errorFiles,
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      totalChunks: 2,
      syncedAt: '2026-12-01T01:00:00.000Z',
    }))

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, '')}
          useWorkspaces={select => select(emptyWorkspaces)}
          t={formatZh}
          status={status}
          sync={sync}
          openSettings={openSettings}
        />,
      )
    })

    const capsuleBtn = container.querySelector<HTMLButtonElement>('button')
    assert(capsuleBtn)
    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-avenlo-kb-errors-overflow]')).not.toBeNull()
    })

    const dialog = document.body.querySelector('[role="dialog"]')!
    const overflow = dialog.querySelector('[data-avenlo-kb-errors-overflow]')!
    expect(overflow.textContent).toContain('还有 3 个错误文件未显示')
    expect(dialog.querySelectorAll('ul li code')).toHaveLength(10)

    const overflowManageBtn = [...overflow.querySelectorAll('button')]
      .find(btn => btn.textContent === zh.indexErrorsManageInSettings)
    assert(overflowManageBtn)
    await act(async () => { overflowManageBtn.click() })
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-avenlo-kb-open-settings]')).not.toBeNull()
    })
    expect(document.body.querySelector('[data-avenlo-kb-global-manage]')).toBeNull()
    expect(document.body.querySelector('[role="dialog"]')?.textContent).not.toContain(zh.ocrEmpty)
    const openSettingsBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-open-settings]')
    assert(openSettingsBtn)
    expect(openSettingsBtn.textContent).toBe(zh.quickManageSettings)
    await act(async () => { openSettingsBtn.click() })
    expect(openSettings).toHaveBeenCalledTimes(2)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, '')}
          useWorkspaces={select => select(emptyWorkspaces)}
          t={formatZh}
          status={status}
          sync={sync}
        />,
      )
    })
    await act(async () => { capsuleBtn.click() })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-avenlo-kb-errors-overflow]')).not.toBeNull()
    })
    const readonlyDialog = document.body.querySelector('[role="dialog"]')!
    expect(readonlyDialog.textContent).toContain('还有 3 个错误文件未显示')
    expect(readonlyDialog.querySelector('[data-avenlo-kb-errors-overflow] button')).toBeNull()
    expect(readonlyDialog.querySelector('[data-avenlo-kb-open-settings]')).toBeNull()
    expect(readonlyDialog.querySelector('[data-avenlo-kb-global-manage]')).toBeNull()
  })
})
