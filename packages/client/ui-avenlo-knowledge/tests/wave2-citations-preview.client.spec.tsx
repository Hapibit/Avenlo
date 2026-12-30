// @vitest-environment jsdom
import { act, useState, useSyncExternalStore, type ComponentProps, type JSX } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Context, Service } from '@deepseek-ai/cordis'
import type { CitationPreviewRequest, KnowledgeSyncSummary } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { EMPTY_CHAT_SNAPSHOT, type ChatNode, type ChatNodeKind, type ChatSnapshot, type ToolCallBlock } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationTurnDataMap } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as knowledgeUi from '../src/client/index.ts'
import { CitationPreviewModal } from '../src/client/CitationPreviewModal.tsx'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import { KnowledgeCitations, KnowledgeTurnCitations } from '../src/client/KnowledgeCitations.tsx'
import { fetchVerifyAnswerCitations } from '../src/client/knowledge-citation.ts'
import { KnowledgeIndexSearch } from '../src/client/KnowledgeIndexSearch.tsx'
import { KnowledgeSettings } from '../src/client/KnowledgeSettingsPage.tsx'
import { createOcrSettings } from '../src/client/ocr-settings.ts'
import type { KnowledgeLibraryActions } from '../src/client/remote.ts'
import { zh } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type TurnProps = ComponentProps<typeof KnowledgeTurnCitations>
type WorkspaceState = Parameters<Parameters<TurnProps['useWorkspaces']>[0]>[0]

function formatZh(key: string, params?: Readonly<Record<string, unknown>>): string {
  const dict: Readonly<Record<string, string>> = zh
  let text = dict[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function sessionHook(sessionId: TurnProps['sessionId']): TurnProps['useSession'] {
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

function workspacesFor(sessionId: TurnProps['sessionId'], path: string, id: string): WorkspaceState {
  return {
    items: [{
      workspaceId: brandString<WorkspaceId>(id),
      defaultEnvironmentId: brandString<EnvironmentId>(`env:${id}`),
      path,
      title: id,
      sessionIds: [sessionId],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

describe('Knowledge Base 2.0 Wave 2 citations modal and search UI fixes', () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null
  let prevShow: PropertyDescriptor | undefined
  let prevClose: PropertyDescriptor | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const proto = HTMLDialogElement.prototype
    prevShow = Object.getOwnPropertyDescriptor(proto, 'showModal')
    prevClose = Object.getOwnPropertyDescriptor(proto, 'close')
    Object.defineProperty(proto, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true },
    })
    Object.defineProperty(proto, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false
        this.dispatchEvent(new Event('close'))
      },
    })
  })

  afterEach(async () => {
    const proto = HTMLDialogElement.prototype
    if (prevShow !== undefined) Object.defineProperty(proto, 'showModal', prevShow)
    else Reflect.deleteProperty(proto, 'showModal')
    if (prevClose !== undefined) Object.defineProperty(proto, 'close', prevClose)
    else Reflect.deleteProperty(proto, 'close')
    await act(async () => { root?.unmount() })
    root = null
    container?.remove()
    container = null
    document.body.replaceChildren()
  })

  it('opens CitationPreviewModal directly from KnowledgeTurnCitations non-PDF preview buttons with <mark> highlight and stale badge', async () => {
    const sid = SessionId('turn-preview-s')
    const sha = 'a'.repeat(64)
    const libId = '22222222-2222-4222-8222-222222222222'
    const readCitationPreview = vi.fn(async () => ({
      found: true,
      path: '.avenlo/knowledge/guide.md',
      startLine: 12,
      endLine: 13,
      excerpt: 'Header line\nExact cited sentence inside markdown.\nFooter line',
      highlightStart: 12,
      highlightEnd: 49,
      stale: true,
      currentSha256: 'b'.repeat(64),
    }))
    const block: ToolCallBlock = {
      kind: 'tool-result',
      seq: 2,
      time: 0,
      callId: 'call-md-1',
      name: 'avenlo_kb_search',
      args: PartialArguments.EMPTY,
      call: { name: 'avenlo_kb_search', argsRaw: '{}' },
      callTime: 0,
      isError: false,
      subCalls: [],
      content: [{ type: 'text', text: '{}' }],
      meta: {
        avenloKnowledgePreviewCitations: [{
          workspaceId: 'ws-turn',
          libraryId: libId,
          path: '.avenlo/knowledge/guide.md',
          sha256: sha,
          format: 'text',
          startLine: 12,
          endLine: 13,
          quote: 'Exact cited sentence inside markdown.',
        }],
      },
    }
    const dataByKind: { [K in ChatNodeKind]?: readonly ChatNode<K>['data'][] } = {
      'tool-call': [{ root: block }],
    }
    const snapshot: ChatSnapshot = {
      ...EMPTY_CHAT_SNAPSHOT,
      nodes: {
        ...EMPTY_CHAT_SNAPSHOT.nodes,
        turnDataSource<K extends ChatNodeKind>(_turn: number, kind: K) {
          return { getSnapshot: () => dataByKind[kind] ?? [], subscribe: () => () => {} }
        },
      },
    }
    const turnDataMap: Partial<ConversationTurnDataMap> = {
      'turn-tail': {
        turn: 1,
        seq: 4,
        time: 0,
        branchUnavailable: false,
        closing: {
          status: 'settled',
          turn: 1,
          step: 1,
          blocks: [],
          time: 0,
          finalNode: { kind: 'assistant', seq: 4, time: 0, turn: 1, step: 1, blocks: [] },
        },
      },
    }
    const turnData: TurnProps['turn']['data'] = {
      get: key => turnDataMap[key],
      source: key => ({
        getSnapshot: () => turnDataMap[key],
        subscribe: () => () => {},
      }),
    }

    await act(async () => {
      root?.render(
        <KnowledgeTurnCitations
          t={formatZh}
          sessionId={sid}
          seq={4}
          turn={{ turn: 1, status: 'closed', start: undefined, end: undefined, steps: [], data: turnData }}
          useSession={sessionHook(sid)}
          useWorkspaces={s => s(workspacesFor(sid, '/repo/turn', 'ws-turn'))}
          useChat={s => s(snapshot)}
          useActiveSession={s => s(sid)}
          renderOriginal={vi.fn()}
          readCitationPreview={readCitationPreview}
        />,
      )
    })

    const btn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-preview-citation]')
    expect(btn).not.toBeNull()
    expect(btn?.textContent).toContain('guide.md')
    expect(btn?.textContent).toContain('12–13')

    await act(async () => { btn?.click() })

    expect(readCitationPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-turn',
        libraryId: libId,
        path: '.avenlo/knowledge/guide.md',
        startLine: 12,
        endLine: 13,
        expectedSha256: sha,
        quote: 'Exact cited sentence inside markdown.',
      }),
      expect.any(AbortSignal),
    )
    const mark = container?.querySelector('[data-avenlo-kb-citation-mark]')
    expect(mark?.textContent).toBe('Exact cited sentence inside markdown.')
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()
  })

  it('fires onClose strictly once in CitationPreviewModal even when dialog.close() dispatches close event', async () => {
    const onClose = vi.fn()
    await act(async () => {
      root?.render(
        <CitationPreviewModal
          request={{ path: '.avenlo/knowledge/doc.md', quote: 'sample' }}
          readCitationPreview={async () => ({
            found: true,
            path: '.avenlo/knowledge/doc.md',
            excerpt: 'sample',
            highlightStart: 0,
            highlightEnd: 6,
            stale: false,
          })}
          onClose={onClose}
          t={formatZh}
        />,
      )
    })

    const closeBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-close]')
    expect(closeBtn).not.toBeNull()
    await act(async () => { closeBtn?.click() })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('forwards startLine/endLine in KnowledgeIndexSearch and passes citationWorkspaceId in single-workspace KnowledgeSettings', async () => {
    const readCitationPreview = vi.fn(async () => ({
      found: true,
      path: '.avenlo/knowledge/rules.md',
      startLine: 44,
      endLine: 46,
      excerpt: 'Rule 44 detail.',
      highlightStart: 0,
      highlightEnd: 15,
      stale: false,
    }))
    await act(async () => {
      root?.render(
        <KnowledgeIndexSearch
          targetId="ws-single"
          citationWorkspaceId="ws-single"
          search={async () => ({
            workspaceRoot: '/repo/single',
            autoSynced: false,
            totalHits: 1,
            hits: [{
              path: '.avenlo/knowledge/rules.md',
              format: 'text',
              sha256: 'c'.repeat(64),
              score: 0.9,
              snippet: 'Rule 44 detail.',
              startLine: 44,
              endLine: 46,
            }],
          })}
          readCitationPreview={readCitationPreview}
          t={formatZh}
        />,
      )
    })

    const input = container?.querySelector<HTMLInputElement>('input[type="search"]')
    if (!input) throw new Error('expected search input')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'Rule')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const form = container?.querySelector('form')
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    const openPreviewBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-preview]')
    expect(openPreviewBtn).not.toBeNull()
    await act(async () => { openPreviewBtn?.click() })

    expect(readCitationPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-single',
        path: '.avenlo/knowledge/rules.md',
        startLine: 44,
        endLine: 46,
      }),
      expect.any(AbortSignal),
    )

    // Verify KnowledgeSettings without `libraries` passes citationWorkspaceId into KnowledgeIndexSearch.
    const settingsReadPreview = vi.fn(async () => ({
      found: true,
      path: '.avenlo/knowledge/ws-doc.md',
      startLine: 7,
      endLine: 8,
      excerpt: 'Workspace scoped sentence.',
      highlightStart: 0,
      highlightEnd: 26,
      stale: false,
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
    const ocr = createOcrSettings(profile)
    const sid = SessionId('settings-ws-only')

    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={s => s(sid)}
            useWorkspaces={s => s(workspacesFor(sid, '/repo/ws-only', 'ws-only-id'))}
            workspaceStatus={async () => ({
              raglite: true,
              workspaceRoot: '/repo/ws-only',
              workspaceHash: 'f'.repeat(24),
              indexedFileCount: 1,
              ocrRequiredFiles: [],
              errorFiles: [],
              skippedLargeFiles: 0,
              totalChunks: 1,
              lastSyncedAt: '2026-12-01T00:00:00.000Z',
            })}
            workspaceFiles={async () => ({ offset: 0, limit: 25, total: 0, undocumentedOversizedCount: 0, items: [] })}
            uploadWorkspaceFile={vi.fn()}
            syncWorkspace={vi.fn()}
            searchWorkspaceIndex={async () => ({
              workspaceRoot: '/repo/ws-only',
              autoSynced: false,
              totalHits: 1,
              hits: [{
                path: '.avenlo/knowledge/ws-doc.md',
                format: 'text',
                sha256: 'd'.repeat(64),
                score: 0.91,
                snippet: 'Workspace scoped sentence.',
                startLine: 7,
                endLine: 8,
              }],
            })}
            readCitationPreview={settingsReadPreview}
            embedding={embedding.actions}
            useEmbeddingSettings={s => s(useSyncExternalStore(
              l => embedding.store.subscribe(l),
              () => embedding.store.getSnapshot(),
            ))}
            useOcrSettings={s => s(useSyncExternalStore(
              l => ocr.store.subscribe(l),
              () => ocr.store.getSnapshot(),
            ))}
          />,
        )
      })

      const settingsSearchInput = container?.querySelector<HTMLInputElement>('input[type="search"]')
      if (!settingsSearchInput) throw new Error('expected settings search input')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(settingsSearchInput, 'Workspace')
        settingsSearchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        container?.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      await act(async () => {
        container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-preview]')?.click()
      })
      expect(settingsReadPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws-only-id',
          path: '.avenlo/knowledge/ws-doc.md',
          startLine: 7,
          endLine: 8,
        }),
        expect.any(AbortSignal),
      )
    } finally {
      ocr.dispose()
      embedding.dispose()
    }
  })

  it('keeps CitationPreviewModal open, preserves search state, and clears stale banner on resync in KnowledgeSettings', async () => {
    const libId = '33333333-3333-4333-8333-333333333333'
    const oldSha = '1'.repeat(64)
    const diskSha = '2'.repeat(64)
    let indexedSha = oldSha

    const syncLibrary = vi.fn(async (): Promise<KnowledgeSyncSummary> => {
      indexedSha = diskSha
      return {
        workspaceRoot: '',
        workspaceHash: libId,
        added: [],
        updated: ['.avenlo/knowledge/linked/abc/guide.md'],
        removed: [],
        unchangedCount: 0,
        ocrRequired: [],
        errors: [],
        skippedLargeFiles: 0,
        indexedFileCount: 1,
        indexedFiles: [],
        totalChunks: 2,
        syncedAt: '2026-12-02T00:00:00.000Z',
      }
    })
    const libraries: KnowledgeLibraryActions = {
      listLibraries: vi.fn(async () => [{
        id: libId,
        name: 'Ground Lib',
        fileCount: 1,
        indexedFileCount: 1,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
        attachedWorkspaceIds: ['ws-keep'],
        linkedFolders: ['D:\\Docs\\notes'],
      }]),
      createLibrary: vi.fn(),
      renameLibrary: vi.fn(),
      deleteLibrary: vi.fn(),
      workspaceLibraries: vi.fn(async () => ({
        workspaceId: 'ws-keep',
        attachedLibraryIds: [libId],
        defaultLibraryId: libId,
        libraries: [],
      })),
      setWorkspaceLibraries: vi.fn(),
      libraryStatus: vi.fn(async () => ({
        raglite: true as const,
        workspaceRoot: '',
        workspaceHash: libId,
        indexedFileCount: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        skippedLargeFiles: 0,
        totalChunks: 2,
        lastSyncedAt: '2026-12-01T00:00:00.000Z',
      })),
      libraryFiles: vi.fn(async () => ({
        offset: 0,
        limit: 25,
        total: 0,
        undocumentedOversizedCount: 0,
        items: [],
      })),
      syncLibrary,
      searchLibrary: vi.fn(async () => ({
        workspaceRoot: '',
        autoSynced: false,
        totalHits: 1,
        hits: [{
          libraryId: libId,
          path: '.avenlo/knowledge/linked/abc/guide.md',
          format: 'text' as const,
          sha256: indexedSha,
          score: 0.94,
          snippet: 'Target updated sentence v2.',
          startLine: 8,
          endLine: 8,
        }],
      })),
      removeLibraryOriginal: vi.fn(),
      listLinkedFolders: vi.fn(async () => ['D:\\Docs\\notes']),
      linkLibraryFolder: vi.fn(),
      unlinkLibraryFolder: vi.fn(),
    }
    const readCitationPreview = vi.fn(async (req: CitationPreviewRequest) => {
      const excerpt = 'Before line\nTarget updated sentence v2.\nAfter line'
      const highlightStart = excerpt.indexOf('Target updated sentence v2.')
      const stale = req.expectedSha256 !== undefined && req.expectedSha256 !== diskSha
      return {
        found: true,
        path: req.path,
        startLine: 8,
        endLine: 8,
        excerpt,
        highlightStart,
        highlightEnd: highlightStart + 'Target updated sentence v2.'.length,
        stale,
        currentSha256: diskSha,
      }
    })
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
    const sid = SessionId('settings-resync-keep')

    try {
      await act(async () => {
        root?.render(
          <KnowledgeSettings
            t={formatZh}
            useSettingsSession={s => s(sid)}
            useWorkspaces={s => s(workspacesFor(sid, '/repo/keep', 'ws-keep'))}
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

      await vi.waitFor(() => {
        expect(container?.querySelector('input[type="search"]')).not.toBeNull()
      })

      const searchInput = container?.querySelector<HTMLInputElement>('input[type="search"]')
      if (!searchInput) throw new Error('expected search input')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(searchInput, 'Target updated')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { searchInput.form?.requestSubmit() })

      const previewBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-preview]')
      expect(previewBtn).not.toBeNull()
      await act(async () => { previewBtn?.click() })

      const dialog = container?.querySelector<HTMLDialogElement>('[data-avenlo-kb-citation-modal]')
      expect(dialog?.open).toBe(true)
      expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()
      expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).toBeNull()

      const resyncBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-resync]')
      expect(resyncBtn).not.toBeNull()
      await act(async () => { resyncBtn?.click() })

      expect(syncLibrary).toHaveBeenCalledTimes(1)
      expect(container?.querySelector<HTMLDialogElement>('[data-avenlo-kb-citation-modal]')?.open).toBe(true)
      expect(container?.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('Target updated')
      expect(container?.querySelector('[data-avenlo-kb-citation-preview]')).not.toBeNull()
      expect(readCitationPreview).toHaveBeenCalledTimes(2)
      expect(readCitationPreview.mock.calls[0]?.[0].expectedSha256).toBe(oldSha)
      expect(readCitationPreview.mock.calls[1]?.[0].expectedSha256).toBeUndefined()
      expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).toBeNull()
      expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).not.toBeNull()
      expect(container?.querySelector('[data-avenlo-kb-citation-mark]')?.textContent).toBe('Target updated sentence v2.')
    } finally {
      embedding.dispose()
    }
  })

  it('memoizes request in KnowledgeCitations across parent rerenders and wires onResync through mountKnowledgeUi', async () => {
    const libId = '44444444-4444-4444-8444-444444444444'
    const oldSha = '5'.repeat(64)
    const diskSha = '6'.repeat(64)
    const sid = SessionId('cit-memo-session')
    let synced = false

    const readCitationPreview = vi.fn(async (req: CitationPreviewRequest) => {
      const stale = !synced || (req.expectedSha256 !== undefined && req.expectedSha256 !== diskSha)
      return {
        found: true,
        path: req.path,
        startLine: 4,
        endLine: 4,
        excerpt: 'Line 3\nStable citation quote.\nLine 5',
        highlightStart: 7,
        highlightEnd: 29,
        stale,
        currentSha256: diskSha,
      }
    })
    const onResync = vi.fn(async () => { synced = true })

    function ParentHarness(): JSX.Element {
      const [tick, setTick] = useState(0)
      return (
        <div>
          <button type="button" data-test-rerender="" onClick={() => { setTick(value => value + 1) }}>
            rerender-{tick}
          </button>
          <KnowledgeCitations
            citations={[]}
            previewCitations={[{
              workspaceId: 'ws-memo',
              libraryId: libId,
              path: '.avenlo/knowledge/notes.md',
              sha256: oldSha,
              format: 'text',
              startLine: 4,
              endLine: 4,
              quote: 'Stable citation quote.',
            }]}
            sessionId={sid}
            renderOriginal={vi.fn()}
            readCitationPreview={readCitationPreview}
            onResync={onResync}
            t={formatZh}
          />
        </div>
      )
    }

    await act(async () => { root?.render(<ParentHarness />) })

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-preview-citation]')?.click()
    })
    expect(readCitationPreview).toHaveBeenCalledTimes(1)
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).not.toBeNull()

    const rerenderBtn = container?.querySelector<HTMLButtonElement>('[data-test-rerender]')
    for (let i = 0; i < 3; i += 1) {
      await act(async () => { rerenderBtn?.click() })
    }
    expect(readCitationPreview).toHaveBeenCalledTimes(1)

    const resyncBtn = container?.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-resync]')
    expect(resyncBtn).not.toBeNull()
    await act(async () => { resyncBtn?.click() })

    expect(onResync).toHaveBeenCalledTimes(1)
    expect(onResync).toHaveBeenCalledWith(expect.objectContaining({ libraryId: libId, path: '.avenlo/knowledge/notes.md' }), sid)
    expect(readCitationPreview).toHaveBeenCalledTimes(2)
    expect(readCitationPreview.mock.calls[1]?.[0].expectedSha256).toBeUndefined()
    expect(container?.querySelector('[data-avenlo-kb-stale-badge]')).toBeNull()
    expect(container?.querySelector('[data-avenlo-kb-verified-badge]')).not.toBeNull()

    const syncLibraryRpc = vi.fn(async () => ({ ok: true as const, value: {} }))
    const syncWorkspaceRpc = vi.fn(async () => ({ ok: true as const, value: {} }))
    const syncSessionRpc = vi.fn(async () => ({ ok: true as const, value: {} }))
    const ctx = new Context()
    class AvenloKnowledgeNamespace extends Service {
      readonly listLibraries = vi.fn()
      readonly createLibrary = vi.fn()
      readonly renameLibrary = vi.fn()
      readonly deleteLibrary = vi.fn()
      readonly workspaceLibraries = vi.fn()
      readonly setWorkspaceLibraries = vi.fn()
      readonly libraryStatus = vi.fn()
      readonly libraryFiles = vi.fn()
      readonly syncLibrary = syncLibraryRpc
      readonly removeLibraryOriginal = vi.fn()
      readonly searchLibrary = vi.fn()
      readonly syncWorkspace = syncWorkspaceRpc
      readonly sync = syncSessionRpc
      readonly readCitationPreview = vi.fn()
      constructor(owner: Context) {
        super(owner, 'remote:avenloKnowledge')
      }
    }
    class RemoteService extends Service {
      constructor() {
        super(ctx, 'remote')
      }
      async $mount() {
        const nsFiber = ctx.plugin({
          name: 'remote:avenloKnowledge',
          apply(subCtx) {
            new AvenloKnowledgeNamespace(subCtx)
          },
        })
        await nsFiber
        return async () => { await nsFiber.dispose() }
      }
    }
    new RemoteService()
    const cfgStore = createSnapshotStore({
      status: 'ready' as const,
      value: {},
      base: {},
      user: {},
      writable: true,
      revision: 1,
    })
    ctx.reflect.provide('fileUpload', { post: vi.fn(), upload: vi.fn(), uploadImage: vi.fn() })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('configForms', {
      get: () => ({
        getSnapshot: () => cfgStore.getSnapshot(),
        subscribe: (listener: () => void) => cfgStore.subscribe(listener),
        mutate: vi.fn(async () => true),
        set: vi.fn(),
        unset: vi.fn(),
      }),
    } as never)
    ctx.provide('uiSession', {
      adapter: {
        current: {
          getSnapshot: () => ({ key: sid, sessionId: sid }),
          subscribe: () => () => {},
        },
        session: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
        switch: vi.fn(async () => {}),
        createBlank: vi.fn(async () => sid),
        refresh: vi.fn(async () => {}),
      },
    } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
        'conversation.chat.turnTail': { kind: 'list', scope: 'session' },
      },
    }, ({ renderSlot }) => {
      void renderSlot
      return null
    })

    const fiber = ctx.plugin(knowledgeUi)
    await fiber
    try {
      await vi.waitFor(() => {
        expect(ctx.slots.entries('conversation.chat.turnTail').some(e => e.options.id === 'avenlo-knowledge-citations')).toBe(true)
      })
      const turnTailEntry = ctx.slots.entries('conversation.chat.turnTail').find(e => e.options.id === 'avenlo-knowledge-citations')
      const citationsFace = turnTailEntry?.inject?.() as ComponentProps<typeof KnowledgeTurnCitations> | undefined
      expect(citationsFace?.onResync).toBeDefined()
      await citationsFace?.onResync?.({
        workspaceId: 'ws-turn',
        libraryId: libId,
        path: '.avenlo/knowledge/notes.md',
        sha256: oldSha,
        format: 'text',
        quote: 'Stable citation quote.',
      }, sid)
      expect(syncLibraryRpc).toHaveBeenCalledWith(libId, 'ws-turn', expect.any(AbortSignal))

      await citationsFace?.onResync?.({
        workspaceId: 'ws-turn',
        path: '.avenlo/knowledge/notes.md',
        sha256: oldSha,
        format: 'text',
        quote: 'Stable citation quote.',
      }, sid)
      expect(syncWorkspaceRpc).toHaveBeenCalledWith('ws-turn', undefined, expect.any(AbortSignal))

      await citationsFace?.onResync?.({
        workspaceId: '',
        path: '.avenlo/knowledge/notes.md',
        sha256: oldSha,
        format: 'text',
        quote: 'Stable citation quote.',
      }, sid)
      expect(syncSessionRpc).toHaveBeenCalledWith(sid, expect.any(AbortSignal))
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('renders subtle verified and unverified answer citation check badges and validates fetchVerifyAnswerCitations payloads', async () => {
    const sid = SessionId('sess-verify-badge')
    const workspace = workspacesFor(sid, '/ws/verify', 'ws-verify')
    const toolBlock: ToolCallBlock = {
      kind: 'tool-result',
      seq: 2,
      time: 0,
      callId: 'kb-search-1',
      name: 'avenlo_kb_search',
      args: PartialArguments.EMPTY,
      call: { name: 'avenlo_kb_search', argsRaw: '{}' },
      callTime: 0,
      isError: false,
      subCalls: [],
      content: [{ type: 'text', text: '{}' }],
      meta: {},
    }
    const snapshot: ChatSnapshot = {
      ...EMPTY_CHAT_SNAPSHOT,
      nodes: {
        ...EMPTY_CHAT_SNAPSHOT.nodes,
        turnDataSource<K extends ChatNodeKind>(_turn: number, kind: K) {
          return {
            getSnapshot: () => (kind === 'tool-call' ? [{ root: toolBlock }] as ChatNode<K>['data'][] : []),
            subscribe: () => () => {},
          }
        },
      },
    }
    const verifyAnswerCitations = vi.fn<NonNullable<TurnProps['verifyAnswerCitations']>>()
      .mockResolvedValueOnce({ verified: true, matchedTokens: ['24%', 'v2.1'], unsupportedTokens: [] })
      .mockResolvedValueOnce({
        verified: false,
        matchedTokens: ['24%'],
        unsupportedTokens: ['99%', '88%', '77%', '66%', '55%', '44%', '33%'],
      })
      .mockResolvedValueOnce(null)
    const renderOriginal = vi.fn<TurnProps['renderOriginal']>(async () => ({ width: 400, height: 600 }))

    const renderTurn = async (answerText: string, key: string): Promise<void> => {
      await act(async () => {
        root?.render(
          <KnowledgeTurnCitations
            key={key}
            t={formatZh}
            sessionId={sid}
            seq={4}
            turn={{
              turn: 1,
              status: 'closed',
              start: undefined,
              end: undefined,
              steps: [],
              data: {
                get: () => ({
                  closing: {
                    status: 'settled',
                    finalNode: { seq: 4, blocks: [{ kind: 'text', text: answerText }] },
                  },
                }),
              } as never,
            }}
            useSession={sessionHook(sid)}
            useWorkspaces={select => select(workspace)}
            useChat={select => select(snapshot)}
            useActiveSession={select => select(sid)}
            renderOriginal={renderOriginal}
            verifyAnswerCitations={verifyAnswerCitations}
          />,
        )
      })
    }

    await renderTurn('增长率为 24%，版本为 v2.1。', 'verified')
    await vi.waitFor(() => {
      const badge = container?.querySelector('[data-avenlo-kb-citation-check="verified"]')
      expect(badge?.textContent).toBe('已核对原件')
      expect(badge?.getAttribute('title')).toContain('24%')
    })
    expect(verifyAnswerCitations).toHaveBeenCalledWith(
      sid,
      '增长率为 24%，版本为 v2.1。',
      1,
      expect.any(AbortSignal),
    )

    await renderTurn('增长率为 99%。', 'unverified')
    await vi.waitFor(() => {
      const badge = container?.querySelector('[data-avenlo-kb-citation-check="unverified"]')
      expect(badge?.textContent).toContain('请核查未佐证项：99%、88%、77%、66%、55%、44% 等 +1 项')
      expect(badge?.getAttribute('title')).toContain('33%')
    })

    await renderTurn('无缓存原文。', 'null-result')
    await act(async () => { await Promise.resolve() })
    expect(container?.querySelector('[data-avenlo-kb-citation-check]')).toBeNull()

    const mockFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        verified: true,
        matchedTokens: ['2026'],
        unsupportedTokens: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ invalid: true }), { status: 200 }))
    vi.stubGlobal('fetch', mockFetch)
    try {
      await expect(fetchVerifyAnswerCitations(sid, '2026', 1, AbortSignal.timeout(5_000))).resolves.toEqual({
        verified: true,
        matchedTokens: ['2026'],
        unsupportedTokens: [],
      })
      await expect(fetchVerifyAnswerCitations(sid, '2026', 1, AbortSignal.timeout(5_000))).resolves.toBeNull()
      expect(mockFetch).toHaveBeenCalledWith(
        'api/avenlo/knowledge/verify-citations',
        expect.objectContaining({ method: 'POST', credentials: 'same-origin', cache: 'no-store' }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
