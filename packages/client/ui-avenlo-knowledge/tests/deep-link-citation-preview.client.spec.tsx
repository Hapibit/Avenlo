// @vitest-environment jsdom
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  AVENLO_EXPLAIN_REACTION_EVENT,
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  CLIENT_STUDY_FIELD_LIMITS,
  type StudyOpenKnowledgeDetail,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeCitationOverlay } from '../src/client/KnowledgeCitationOverlay.tsx'
import { KnowledgeEntry, zh } from '../src/client/index.ts'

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
        displayTitle: 'Study Session',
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
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

function dispatchOpenKnowledge(detail: StudyOpenKnowledgeDetail): void {
  window.dispatchEvent(new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, { detail }))
}

describe('Knowledge S4: exact page/line deep-link preview in KnowledgeEntry', () => {
  let root: Root | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (root !== null) {
      act(() => { root?.unmount() })
      root = null
    }
    container?.remove()
    container = null
  })

  it('opens CitationPreviewModal directly positioned at exact libraryId/path/page/startLine/expectedSha256', async () => {
    const sid = SessionId('sess-deeplink-preview')
    const workspacesStore = createSnapshotStore<WorkspaceState>(workspacesFor(sid, '/tmp/ws-dl', 'ws-dl'))
    const useWorkspaces: EntryProps['useWorkspaces'] = selector => selector(workspacesStore.getSnapshot())
    const expectedSha = 'a'.repeat(64)

    const readCitationPreview = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      found: true,
      path: 'textbooks/ch4.pdf',
      page: 18,
      startLine: 120,
      endLine: 124,
      excerpt: 'Line 120: Subtract max(z) before exp(z) to keep Softmax numerically stable.',
      highlightStart: 0,
      highlightEnd: 0,
      stale: false,
      currentSha256: expectedSha,
    }))
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-dl',
      autoSynced: false,
      totalHits: 0,
      hits: [],
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '/tmp/ws-dl',
      workspaceHash: 'hash-dl',
      indexedFileCount: 3,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 12,
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-dl',
      workspaceHash: 'hash-dl',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 3,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 3,
      indexedFiles: [],
      totalChunks: 12,
      syncedAt: '2026-12-20T00:00:00.000Z',
    }))

    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sid}
          useSession={sessionHook(sid)}
          useSessions={sessionCatalogHook(sid, '/tmp/ws-dl')}
          useWorkspaces={useWorkspaces}
          status={status}
          searchIndex={searchIndex}
          sync={sync}
          readCitationPreview={readCitationPreview}
          t={formatZh}
        />,
      )
    })

    // Events for another session must be ignored
    await act(async () => {
      dispatchOpenKnowledge({
        sessionId: 'other-session',
        open: true,
        path: 'textbooks/ch4.pdf',
        page: 18,
      })
    })
    expect(readCitationPreview).not.toHaveBeenCalled()

    await act(async () => {
      dispatchOpenKnowledge({
        sessionId: sid,
        open: true,
        query: 'textbooks/ch4.pdf',
        libraryId: 'lib-dl',
        path: 'textbooks/ch4.pdf',
        title: 'Deep Learning Ch.4',
        page: 18,
        startLine: 120,
        expectedSha256: expectedSha,
      })
    })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector('[data-avenlo-kb-citation-excerpt]')).not.toBeNull()
    })

    // Direct citation modal opens without forcing the search popover open
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(searchIndex).not.toHaveBeenCalled()
    expect(readCitationPreview).toHaveBeenCalledTimes(1)
    expect(readCitationPreview.mock.calls[0]?.[0]).toEqual({
      libraryId: 'lib-dl',
      workspaceId: 'ws-dl',
      path: 'textbooks/ch4.pdf',
      page: 18,
      startLine: 120,
      expectedSha256: expectedSha,
    })

    const modal = document.body.querySelector('[data-avenlo-kb-citation-modal]')!
    expect(modal.textContent).toContain('Deep Learning Ch.4')
    expect(modal.textContent).toContain('textbooks/ch4.pdf')
    expect(modal.querySelector('[data-avenlo-kb-citation-location]')?.textContent).toContain('18')
    expect(modal.querySelector('[data-avenlo-kb-citation-location]')?.textContent).toContain('120–124')
    expect(modal.querySelector('[data-avenlo-kb-citation-excerpt]')?.textContent).toContain('Subtract max(z)')

    const closeBtn = modal.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-close]')!
    await act(async () => { closeBtn.click() })
    expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).toBeNull()

    // Re-opening and dispatching open: false closes the direct citation modal as well
    await act(async () => {
      dispatchOpenKnowledge({
        sessionId: sid,
        open: true,
        libraryId: 'lib-dl',
        path: 'textbooks/ch4.pdf',
        page: 18,
      })
    })
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).not.toBeNull()
    })
    await act(async () => {
      dispatchOpenKnowledge({ sessionId: sid, open: false })
    })
    expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).toBeNull()
  })

  it('preserves existing search popover behavior when path is absent or readCitationPreview is unavailable', async () => {
    const sid = SessionId('sess-fallback-search')
    const workspacesStore = createSnapshotStore<WorkspaceState>(workspacesFor(sid, '/tmp/ws-fb', 'ws-fb'))
    const useWorkspaces: EntryProps['useWorkspaces'] = selector => selector(workspacesStore.getSnapshot())

    const readCitationPreview = vi.fn(async (_request: unknown, _signal?: AbortSignal) => ({
      found: true,
      path: 'unused.md',
      excerpt: '',
      highlightStart: 0,
      highlightEnd: 0,
      stale: false,
    }))
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-fb',
      autoSynced: false,
      totalHits: 1,
      hits: [{
        path: 'notes/backprop.md',
        format: 'text' as const,
        sha256: 'b'.repeat(64),
        score: 0.91,
        snippet: '反向传播链式法则推导',
        startLine: 5,
        endLine: 5,
      }],
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '/tmp/ws-fb',
      workspaceHash: 'hash-fb',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 2,
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-fb',
      workspaceHash: 'hash-fb',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      indexedFiles: [],
      totalChunks: 2,
      syncedAt: '2026-12-20T00:00:00.000Z',
    }))

    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sid}
          useSession={sessionHook(sid)}
          useSessions={sessionCatalogHook(sid, '/tmp/ws-fb')}
          useWorkspaces={useWorkspaces}
          status={status}
          searchIndex={searchIndex}
          sync={sync}
          readCitationPreview={readCitationPreview}
          t={formatZh}
        />,
      )
    })

    // Query-only event preserves existing popover search behavior
    await act(async () => {
      dispatchOpenKnowledge({ sessionId: sid, open: true, query: '反向传播' })
    })

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('反向传播链式法则推导')
    })
    expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).toBeNull()
    expect(readCitationPreview).not.toHaveBeenCalled()
    expect(searchIndex).toHaveBeenCalledWith(sid, '反向传播', expect.any(AbortSignal))

    // Unsafe traversal or Windows NT device path must never reach readCitationPreview
    await act(async () => {
      dispatchOpenKnowledge({ sessionId: sid, open: true, path: '..\\..\\secret.txt', page: 1 })
      dispatchOpenKnowledge({ sessionId: sid, open: true, path: '\\??\\C:\\Windows\\win.ini', page: 1 })
    })
    expect(readCitationPreview).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).toBeNull()

    // Without readCitationPreview (e.g. remote RAGFlow mode), a path event degrades cleanly to popover search
    searchIndex.mockClear()
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sid}
          useSession={sessionHook(sid)}
          useSessions={sessionCatalogHook(sid, '/tmp/ws-fb')}
          useWorkspaces={useWorkspaces}
          status={status}
          searchIndex={searchIndex}
          sync={sync}
          t={formatZh}
        />,
      )
    })
    await act(async () => {
      dispatchOpenKnowledge({
        sessionId: sid,
        open: true,
        path: 'notes/backprop.md',
        page: 2,
      })
    })
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(searchIndex).toHaveBeenCalledWith(sid, 'notes/backprop.md', expect.any(AbortSignal))
    })
    expect(document.body.querySelector('[data-avenlo-kb-citation-modal]')).toBeNull()
  })

  it('mounts KnowledgeCitationOverlay at shell.overlay, calls preventDefault to avoid duplicate KnowledgeEntry modals, dispatches study reaction, and rejects unsafe paths', async () => {
    const sid = SessionId('sess-overlay-study')
    const workspacesStore = createSnapshotStore<WorkspaceState>(workspacesFor(sid, '/tmp/ws-ov', 'ws-ov'))
    const useWorkspaces: EntryProps['useWorkspaces'] = selector => selector(workspacesStore.getSnapshot())
    const expectedSha = 'c'.repeat(64)
    const readCitationPreview = vi.fn(async () => ({
      found: true,
      path: 'books/linear-algebra.pdf',
      page: 9,
      startLine: 40,
      endLine: 44,
      excerpt: 'Eigenvalues satisfy det(A - lambda I) = 0.',
      highlightStart: 0,
      highlightEnd: 11,
      stale: false,
      currentSha256: expectedSha,
    }))
    const status = vi.fn(async () => ({
      raglite: true as const,
      workspaceRoot: '/tmp/ws-ov',
      workspaceHash: 'hash-ov',
      indexedFileCount: 1,
      ocrRequiredFiles: [],
      errorFiles: [],
      skippedLargeFiles: 0,
      totalChunks: 4,
      lastSyncedAt: '2026-12-20T00:00:00.000Z',
    }))
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-ov',
      autoSynced: false,
      totalHits: 0,
      hits: [],
    }))
    const sync = vi.fn(async () => ({
      workspaceRoot: '/tmp/ws-ov',
      workspaceHash: 'hash-ov',
      added: [],
      updated: [],
      removed: [],
      unchangedCount: 1,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      indexedFiles: [],
      totalChunks: 4,
      syncedAt: '2026-12-20T00:00:00.000Z',
    }))

    await act(async () => {
      root?.render(
        <>
          <KnowledgeCitationOverlay
            readCitationPreview={readCitationPreview}
            getActiveSessionId={() => sid}
            getActiveWorkspaceId={() => 'ws-other'}
            t={formatZh}
          />
          <KnowledgeEntry
            sessionId={sid}
            useSession={sessionHook(sid)}
            useSessions={sessionCatalogHook(sid, '/tmp/ws-ov')}
            useWorkspaces={useWorkspaces}
            status={status}
            searchIndex={searchIndex}
            sync={sync}
            readCitationPreview={readCitationPreview}
            t={formatZh}
          />
        </>,
      )
    })

    const unsafePaths = [
      'notes/\u001bescape.md',
      'notes/\ud800lone.md',
      '//??/C:/Windows/win.ini',
      `${'a'.repeat(CLIENT_STUDY_FIELD_LIMITS.pathMaxChars + 1)}.md`,
    ]
    for (const unsafePath of unsafePaths) {
      const ev = new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, {
        detail: { sessionId: sid, open: true, path: unsafePath, page: 1 },
        cancelable: true,
      })
      await act(async () => { window.dispatchEvent(ev) })
      expect(ev.defaultPrevented).toBe(false)
    }
    expect(readCitationPreview).not.toHaveBeenCalled()

    const deepLinkEvent = new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, {
      detail: {
        sessionId: sid,
        open: true,
        libraryId: 'lib-la',
        workspaceId: 'ws-ov',
        path: 'books/linear-algebra.pdf',
        title: 'Linear Algebra Ch.2',
        page: 9,
        startLine: 40,
        expectedSha256: expectedSha,
      },
      cancelable: true,
    })
    await act(async () => { window.dispatchEvent(deepLinkEvent) })
    expect(deepLinkEvent.defaultPrevented).toBe(true)

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      expect(document.body.querySelectorAll('[data-avenlo-kb-citation-modal]')).toHaveLength(1)
      expect(document.body.querySelector('[data-avenlo-kb-citation-excerpt]')).not.toBeNull()
    })
    expect(readCitationPreview).toHaveBeenCalledTimes(1)
    expect(readCitationPreview).toHaveBeenLastCalledWith({
      libraryId: 'lib-la',
      workspaceId: 'ws-ov',
      path: 'books/linear-algebra.pdf',
      page: 9,
      startLine: 40,
      expectedSha256: expectedSha,
    }, expect.any(AbortSignal))

    const reactions: Record<string, unknown>[] = []
    const addBtn = document.body.querySelector<HTMLButtonElement>('[data-avenlo-kb-citation-add-study]')!
    // 1. Without an accepting study listener, CitationPreviewModal must show role="alert" and NEVER show a green badge.
    await act(async () => { addBtn.click() })
    expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')).toBeNull()
    expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')?.getAttribute('role')).toBe('alert')

    // 2. Even if a legacy listener calls preventDefault() without supplying onAck, NEVER fake green success.
    const onNoAck = (event: Event): void => { event.preventDefault() }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onNoAck)
    try {
      await act(async () => { addBtn.click() })
      expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')).toBeNull()
      expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')?.getAttribute('role')).toBe('alert')
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onNoAck)
    }

    // 3. Deferred { ok: true } shows pending state first, then green badge, and omits `outcome`.
    let settleAck: ((value: { readonly ok: boolean; readonly error?: string }) => void) | undefined
    const onOkReaction = (event: Event): void => {
      event.preventDefault()
      const detail = (event as CustomEvent<Record<string, unknown>>).detail
      reactions.push(detail)
      const onAck = detail.onAck as ((p: Promise<{ readonly ok: boolean; readonly error?: string }>) => void) | undefined
      onAck?.(new Promise((resolve) => { settleAck = resolve }))
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onOkReaction)
    try {
      await act(async () => { addBtn.click() })
      expect(addBtn.disabled).toBe(true)
      expect(addBtn.getAttribute('aria-busy')).toBe('true')
      expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')).toBeNull()
      expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')).toBeNull()

      await act(async () => {
        settleAck?.({ ok: true })
        await Promise.resolve()
      })
      await vi.waitFor(async () => {
        await act(async () => { await Promise.resolve() })
        expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')?.textContent).toContain(zh.citationAddedToStudy)
      })
      expect(addBtn.disabled).toBe(false)
      expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')).toBeNull()
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onOkReaction)
    }

    expect(reactions).toHaveLength(1)
    expect(reactions[0]).not.toHaveProperty('outcome')
    expect(reactions[0]).toMatchObject({
      sessionId: sid,
      kind: 'confused',
      topic: 'Linear Algebra Ch.2',
      escapeHatch: true,
      sourceRef: {
        libraryId: 'lib-la',
        workspaceId: 'ws-ov',
        path: 'books/linear-algebra.pdf',
        title: 'Linear Algebra Ch.2',
        page: 9,
        startLine: 40,
        expectedSha256: expectedSha,
      },
    })

    // 4. { ok: false, error } clears any green badge and shows role="alert" with the refusal message.
    const onFailReaction = (event: Event): void => {
      event.preventDefault()
      const detail = (event as CustomEvent<Record<string, unknown>>).detail
      const onAck = detail.onAck as ((p: Promise<{ readonly ok: boolean; readonly error?: string }>) => void) | undefined
      onAck?.(Promise.resolve({ ok: false, error: 'memory: 拒绝保存密钥、密码、证件或银行卡等敏感内容。' }))
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onFailReaction)
    try {
      await act(async () => { addBtn.click() })
      await vi.waitFor(async () => {
        await act(async () => { await Promise.resolve() })
        expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')?.textContent).toContain('拒绝保存密钥')
      })
      expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')).toBeNull()
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onFailReaction)
    }

    // 5. Rejected ack promise also renders role="alert" and never shows the green badge.
    const onRejectReaction = (event: Event): void => {
      event.preventDefault()
      const detail = (event as CustomEvent<Record<string, unknown>>).detail
      const onAck = detail.onAck as ((p: Promise<{ readonly ok: boolean; readonly error?: string }>) => void) | undefined
      onAck?.(Promise.reject(new Error('network error')))
    }
    window.addEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onRejectReaction)
    try {
      await act(async () => { addBtn.click() })
      await vi.waitFor(async () => {
        await act(async () => { await Promise.resolve() })
        expect(document.body.querySelector('[data-avenlo-kb-citation-add-study-error]')?.textContent).toContain(zh.errorNetwork)
      })
      expect(document.body.querySelector('[data-avenlo-kb-citation-added-study]')).toBeNull()
    } finally {
      window.removeEventListener(AVENLO_EXPLAIN_REACTION_EVENT, onRejectReaction)
    }
  })
})
