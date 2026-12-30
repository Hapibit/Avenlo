// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import knowledgeRemote from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type { KnowledgeStatus, KnowledgeSyncSummary } from '@deepseek-ai/dsh-avenlo-knowledge/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { act, useSyncExternalStore, type ComponentProps, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KnowledgeEntry,
  zh,
  type KnowledgeEntryInjected,
} from '../src/client/index.ts'
import * as knowledgeUi from '../src/client/index.ts'
import { KnowledgeSettings } from '../src/client/KnowledgeSettingsPage.tsx'
import { KnowledgeFileActions } from '../src/client/KnowledgeFileActions.tsx'
import { KnowledgeCitations, KnowledgeTurnCitations } from '../src/client/KnowledgeCitations.tsx'
import { createOcrSettings } from '../src/client/ocr-settings.ts'
import type { KnowledgeUploadCarrier } from '../src/client/workspace-upload.ts'
import type { KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { EMPTY_CHAT_SNAPSHOT, type ChatNode, type ChatNodeKind, type ChatSnapshot, type ToolCallBlock } from '@deepseek-ai/dsh-client-ui-chat/client'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type EntryProps = ComponentProps<typeof KnowledgeEntry>
type SettingsProps = ComponentProps<typeof KnowledgeSettings>
type WorkspaceState = Parameters<Parameters<EntryProps['useWorkspaces']>[0]>[0]
type SessionCatalogHook = PropsRuntime<'conversation.session.header.utilities'>['useSessions']

function sessionCatalogHook(sessionId?: EntryProps['sessionId'], cwd?: string): SessionCatalogHook {
  return selector => selector({
    ids: sessionId === undefined ? [] : [sessionId],
    byId: sessionId === undefined ? {} : {
      [sessionId]: {
        id: sessionId, displayTitle: 'Restored Session', ...(cwd === undefined ? {} : { cwd }),
        running: false, retainedBy: {}, blank: false, updatedAt: 0,
      },
    },
    phase: 'ready', projectionsBySession: {},
  })
}

function sessionHook(sessionId: EntryProps['sessionId'], blank = false): EntryProps['useSession'] {
  return selector => selector({
    sessionId, blank, running: false, pendingSubmissions: [], subagent: null, removed: false,
    openState: 'open', openError: null, hasMore: false, historyWasPartial: false, loadingOlder: false, historyLoadStatus: 'idle', promptError: null,
    lastAgentError: null, promptAttempted: !blank, awaitingFirstTurn: false,
  })
}

function workspaces(sessionId: EntryProps['sessionId'], path: string, id = path): WorkspaceState {
  return {
    items: [{
      workspaceId: brandString<WorkspaceId>(id), defaultEnvironmentId: brandString<EnvironmentId>(`env:${id}`), path, title: id, sessionIds: [sessionId],
      createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z',
    }], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }
}

function statusFor(workspaceRoot: string, indexedFileCount: number): KnowledgeStatus {
  return {
    workspaceRoot, workspaceHash: 'abcdef1234567890abcdef12', indexedFileCount, ocrRequiredFiles: [], errorFiles: [],
    skippedLargeFiles: 0, totalChunks: indexedFileCount, lastSyncedAt: null,
  }
}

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

function assertInjectedActions(value: unknown): asserts value is KnowledgeEntryInjected {
  assert(typeof value === 'object' && value !== null)
  assert('status' in value && typeof value.status === 'function')
  assert('sync' in value && typeof value.sync === 'function')
}

const unavailableEmbedding: Pick<SettingsProps, 'embedding' | 'useEmbeddingSettings'> = {
  embedding: { edit() {}, resetField() {}, save() {}, discard() {} },
  useEmbeddingSettings: selector => selector({
    available: false, writable: false, dirty: false, invalid: false, saving: false, failed: false,
    incomplete: false, configured: false,
    showLocal: false, mode: 'lexical', region: 'beijing', bailianModel: 'text-embedding-v4', workspaceIds: [],
    endpoint: { text: '', invalid: false, overridden: false }, model: { text: '', invalid: false, overridden: false },
  }),
}

describe('@deepseek-ai/dsh-client-ui-avenlo-knowledge', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('mounts the Remote, registers the header and settings entries, and disposes cleanly', async () => {
    const ctx = new Context()
    const events: string[] = []
    const statusMock = vi.fn(async (_sessionId: string): Promise<RemoteResult<KnowledgeStatus | null>> => ({
      ok: true,
      value: null,
    }))
    const syncMock = vi.fn(async (_sessionId: string): Promise<RemoteResult<KnowledgeSyncSummary>> => ({
      ok: true,
      value: {
        workspaceRoot: '/repo/alpha',
        workspaceHash: '1234567890abcdef12345678',
        added: [],
        updated: [],
        removed: [],
        unchangedCount: 0,
        ocrRequired: [],
        errors: [],
        skippedLargeFiles: 0,
        indexedFileCount: 0,
        totalChunks: 0,
        syncedAt: '2026-11-17T00:00:00.000Z',
      },
    }))
    const syncWorkspaceMock = vi.fn((_workspaceId: string, _paths?: readonly string[], _signal?: AbortSignal) =>
      syncMock(_workspaceId))
    const searchWorkspaceIndexMock = vi.fn(async (
      _workspaceId: string,
      _query: string,
      _filter?: unknown,
      _signal?: AbortSignal,
    ) => ({
      ok: true,
      value: { workspaceRoot: '/repo/alpha', autoSynced: false, totalHits: 0, hits: [] },
    } as const))
    const config = createSnapshotStore({
      status: 'ready', value: {}, base: {}, user: {}, writable: true, revision: 14,
    })
    const mutate = vi.fn(async () => true)

    class AvenloKnowledgeNamespace extends Service {
      readonly status = statusMock
      readonly sync = syncMock
      readonly syncWorkspace = syncWorkspaceMock
      readonly searchWorkspaceIndex = searchWorkspaceIndexMock
      constructor(owner: Context) {
        super(owner, 'remote:avenloKnowledge')
      }
    }

    class RemoteService extends Service {
      constructor() {
        super(ctx, 'remote')
      }
      async $mount(contribution: TypertRemoteContribution) {
        events.push(`mount:${contribution.package}`)
        const nsFiber = ctx.plugin({
          name: 'remote:avenloKnowledge',
          apply(subCtx) {
            new AvenloKnowledgeNamespace(subCtx)
          },
        })
        await nsFiber
        return async () => {
          events.push(`dispose:${contribution.package}`)
          await nsFiber.dispose()
        }
      }
    }

    new RemoteService()
    const post = vi.fn<KnowledgeUploadCarrier['post']>()
    ctx.reflect.provide('fileUpload', { post, upload: vi.fn(), uploadImage: vi.fn() })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('configForms', { get: (namespace: string) => {
      expect(namespace).toBe('avenlo-knowledge')
      return { getSnapshot: () => config.getSnapshot(), subscribe: (listener: () => void) => config.subscribe(listener), mutate }
    } } as never)
    ctx.provide('uiSession', { adapter: { current: {
      getSnapshot: () => ({ key: 'sess-1' }),
      subscribe: () => () => {},
    } } } as never)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
        'settings.section': { kind: 'list', scope: 'root' },
        'conversation.chat.turnTail': { kind: 'list', scope: 'session' },
        'conversation.input.left': { kind: 'list', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin(knowledgeUi)
      await fiber
      await vi.waitFor(() => {
        expect(events).toEqual([`mount:${knowledgeRemote.package}`])
      })

      // Verify Cordis enforces inject before accessing remote.avenloKnowledge
      let uninjectedErr: unknown
      const probe = ctx.plugin({
        inject: ['remote'],
        apply(probeCtx) {
          try {
            void probeCtx.remote.avenloKnowledge
          } catch (err) {
            uninjectedErr = err
          }
        },
      })
      await probe
      await probe.dispose()
      expect(uninjectedErr).toBeInstanceOf(Error)
      expect((uninjectedErr as Error).message).toContain('cannot get property "remote:avenloKnowledge" without inject')

      // Both surfaces use the same mounted Remote. The Composer remains workspace-agnostic.
      const headerEntries = ctx.slots.entries('conversation.session.header.utilities')
      const kbHeaderEntry = headerEntries.find(entry => entry.component === KnowledgeEntry)
      expect(kbHeaderEntry).toBeDefined()
      expect(ctx.slots.entries('settings.section').map(entry => entry.options.id)).toEqual(['avenlo-knowledge'])
      const iconEntries = ctx.slots.entries('settings.section.icon')
      expect(iconEntries).toHaveLength(1)
      expect(iconEntries[0]?.options.id).toBe('avenlo-knowledge')
      const IconComponent = iconEntries[0]?.component as ComponentType<{ size?: number }>
      assert(IconComponent)
      const iconHost = document.createElement('div')
      const iconRoot = createRoot(iconHost)
      act(() => { iconRoot.render(<IconComponent size={16} />) })
      const bookIcon = iconHost.querySelector('svg')
      expect(bookIcon?.getAttribute('stroke-width')).toBe('1.9')
      expect(bookIcon?.getAttribute('viewBox')).toBe('0 0 24 24')
      expect(iconHost.querySelector('path[d="M12 6.5V21"]')).not.toBeNull()
      act(() => { iconRoot.unmount() })
      expect(ctx.slots.entries('conversation.chat.turnTail').map(entry => entry.options.id)).toEqual(['avenlo-knowledge-citations'])
      const settings = ctx.slots.entries('settings.section')[0]
      assert(settings?.inject)
      const settingsFace = Reflect.apply(settings.inject, undefined, []) as knowledgeUi.KnowledgeSettingsInjected
      const embedding = settingsFace.embedding
      expect(embedding).toBeDefined()
      expect(settingsFace.ocr).toBeDefined()
      expect(settingsFace.hooks.ocrSettings).toBeDefined()
      assert(embedding)
      root = createRoot(container)
      await act(async () => {
        root?.render(<KnowledgeSettings
          t={formatZh}
          useSettingsSession={selector => selector(undefined)}
          useWorkspaces={selector => selector({ ...workspaces(SessionId('unused'), '/unused'), items: [] })}
          workspaceStatus={settingsFace.workspaceStatus}
          syncWorkspace={settingsFace.syncWorkspace}
          searchWorkspaceIndex={settingsFace.searchWorkspaceIndex}
          workspaceFiles={settingsFace.workspaceFiles}
          uploadWorkspaceFile={settingsFace.uploadWorkspaceFile}
          embedding={embedding}
          useEmbeddingSettings={(selector) => {
            const store = settingsFace.hooks.embeddingSettings
            return selector(useSyncExternalStore(listener => store.subscribe(listener), () => store.getSnapshot()))
          }}
        />)
      })
      const localTab = container.querySelector<HTMLButtonElement>('#knowledge-embedding-provider-local')
      const engine = localTab?.closest('details')?.querySelector('summary')
      assert(localTab && engine)
      await act(async () => { engine.click() })
      expect(container.querySelector('#knowledge-embedding-endpoint')).toBeNull()
      expect(container.querySelector('#knowledge-embedding-model')).toBeNull()
      expect(container.textContent).not.toContain(zh.embeddingScanLocal)
      await act(async () => { localTab.click() })
      const endpoint = container.querySelector<HTMLInputElement>('#knowledge-embedding-endpoint')
      const model = container.querySelector<HTMLInputElement>('#knowledge-embedding-model')
      const save = [...container.querySelectorAll('button')].find(button => button.textContent === zh.embeddingSave)
      assert(endpoint && model && save)
      async function type(input: HTMLInputElement, value: string): Promise<void> {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      await type(endpoint, 'http://127.0.0.1:8765/v1/embeddings')
      expect(save.disabled).toBe(true)
      await type(model, 'synthetic-embed')
      await type(endpoint, 'https://embeddings.example/v1/embeddings')
      expect(save.disabled).toBe(true)
      await type(endpoint, 'http://user:pass@127.0.0.1:8765/v1/embeddings')
      expect(save.disabled).toBe(true)
      await type(endpoint, 'http://127.0.0.1:8765/v1/embeddings')
      expect(save.disabled).toBe(false)
      expect(mutate).not.toHaveBeenCalled()
      await act(async () => { save.click() })
      expect(mutate).toHaveBeenCalledExactlyOnceWith([
        { op: 'set', path: ['localEmbedding', 'endpoint'], value: 'http://127.0.0.1:8765/v1/embeddings' },
        { op: 'set', path: ['localEmbedding', 'model'], value: 'synthetic-embed' },
        { op: 'set', path: ['embeddingMode'], value: 'local' },
      ], 14)
      expect(ctx.slots.entries('conversation.input.left')).toHaveLength(0)
      expect(ctx.slots.entries('conversation.input.right')).toHaveLength(0)

      const injected = Reflect.apply(kbHeaderEntry!.inject!, undefined, [])
      assertInjectedActions(injected)
      await injected.status('sess-1')
      expect(statusMock).toHaveBeenCalledWith('sess-1', undefined)
      assert(injected.workspaceActions?.searchIndex !== undefined)
      const signal = new AbortController().signal
      const uploadedPath = '.avenlo/knowledge/主题 & 来源.md'
      const file = new File(['source'], '主题 & 来源.md')
      post.mockResolvedValueOnce({ status: 200, body: JSON.stringify({ ok: true, value: {
        path: uploadedPath, size: file.size, file: { path: uploadedPath, status: 'indexed' },
      } }) })
      await expect(settingsFace.uploadWorkspaceFile(brandString<WorkspaceId>('ws-alpha'), file, signal))
        .resolves.toEqual({ kind: 'saved', path: uploadedPath, fileStatus: 'indexed' })
      expect(post).toHaveBeenCalledExactlyOnceWith({
        path: 'api/avenlo/knowledge/upload?workspaceId=ws-alpha&name=%E4%B8%BB%E9%A2%98+%26+%E6%9D%A5%E6%BA%90.md',
        body: file, headers: { 'content-type': 'application/octet-stream' }, signal,
      })
      post.mockResolvedValueOnce({ status: 200, body: JSON.stringify({ ok: true, value: {
        path: uploadedPath, size: file.size + 1, file: { path: uploadedPath, status: 'indexed' },
      } }) })
      await expect(settingsFace.uploadWorkspaceFile(brandString<WorkspaceId>('ws-alpha'), file, signal))
        .rejects.toThrow('Invalid workspace knowledge upload response')
      await injected.workspaceActions.sync('ws-alpha')
      await injected.workspaceActions.searchIndex('ws-alpha', 'needle', signal)
      expect(syncWorkspaceMock).toHaveBeenCalledWith('ws-alpha', undefined, undefined)
      expect(searchWorkspaceIndexMock).toHaveBeenCalledWith('ws-alpha', 'needle', undefined, signal)

      await fiber.dispose()
      expect(ctx.slots.entries('settings.section')).toHaveLength(0)
      expect(events).toEqual([
        `mount:${knowledgeRemote.package}`,
        `dispose:${knowledgeRemote.package}`,
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('lists registered workspaces without a current Session and scopes settings actions to the selection', async () => {
    const alpha = SessionId('sess-settings-alpha'), beta = SessionId('sess-settings-beta')
    const alphaWorkspace = workspaces(alpha, '/repo/alpha', 'ws-alpha')
    const workspaceState = { ...alphaWorkspace, items: [...alphaWorkspace.items, ...workspaces(beta, '/repo/beta', 'ws-beta').items] }
    const workspaceStatus = vi.fn(async (id: string) => ({
      ...statusFor(id === 'ws-alpha' ? '/repo/alpha' : '/repo/beta', 6), lastSyncedAt: '2026-11-19T00:00:00.000Z',
    }))
    const syncWorkspace = vi.fn(async (_id: string): Promise<KnowledgeSyncSummary> => ({
      workspaceRoot: '/repo/beta', workspaceHash: 'abcdef1234567890abcdef12', added: [], updated: [], removed: [],
      unchangedCount: 6, ocrRequired: [], errors: [], skippedLargeFiles: 0, indexedFileCount: 6,
      totalChunks: 6, syncedAt: '2026-11-19T00:00:00.000Z',
    }))
    const workspaceFiles = vi.fn(async (_id: string, offset: number, limit: number, _signal?: AbortSignal) => ({
      total: 26, offset, undocumentedOversizedCount: 0, items: offset === 0
        ? Array.from({ length: limit }, (_, i) => ({
          path: i === 0 ? 'first.md' : `page-${i}.md`, format: 'text' as const, size: 89, status: 'indexed' as const, chunkCount: 1,
        }))
        : [{ path: 'last.pdf', format: 'pdf' as const, size: 99, status: 'ocr_required' as const, chunkCount: 0, blankPages: [2] }],
    }))
    const searchWorkspaceIndex = vi.fn(async () => ({
      workspaceRoot: '/repo/beta', totalHits: 0, hits: [], autoSynced: false, retrievalMode: 'lexical' as const,
    }))
    root = createRoot(container)
    const renderSettings = (sessionId?: string) => act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={selector => selector(sessionId)}
          useWorkspaces={selector => selector(workspaceState)}
          workspaceStatus={workspaceStatus}
          syncWorkspace={syncWorkspace}
          searchWorkspaceIndex={searchWorkspaceIndex}
          workspaceFiles={workspaceFiles}
          uploadWorkspaceFile={vi.fn()}
          {...unavailableEmbedding}
        />,
      )
    })

    await renderSettings()
    const selectTrigger = (): HTMLButtonElement => {
      const btn = container.querySelector<HTMLButtonElement>('#knowledge-workspace-select')
      assert(btn)
      return btn
    }
    const pickWorkspace = async (workspaceLabel: string): Promise<void> => {
      await act(async () => { selectTrigger().click() })
      const option = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find(item => item.textContent?.trim() === workspaceLabel)
      assert(option)
      await act(async () => { option.click() })
    }
    await act(async () => { selectTrigger().click() })
    expect([...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].map(item => item.textContent?.trim()))
      .toEqual([zh.registeredWorkspaces, 'ws-alpha', 'ws-beta'])
    await act(async () => { selectTrigger().click() })
    expect(workspaceStatus).not.toHaveBeenCalled()
    const betaFromOverview = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('ws-beta'))
    assert(betaFromOverview)
    await act(async () => { betaFromOverview.click() })
    expect(selectTrigger().getAttribute('data-selected-value')).toBe('ws-beta')
    expect(workspaceStatus).toHaveBeenLastCalledWith('ws-beta', expect.any(AbortSignal))
    await renderSettings(alpha)
    expect(selectTrigger().getAttribute('data-selected-value')).toBe('ws-alpha')
    expect(container.textContent).toContain('/repo/alpha')
    expect(container.textContent).toContain('已收录 6 份文档')
    expect(container.textContent).toContain('first.md')
    const nextPage = [...container.querySelectorAll('button')].find(button => button.textContent === '下一页')
    assert(nextPage)
    await act(async () => { nextPage.click() })
    expect(container.textContent).toContain('last.pdf')
    expect(container.textContent).toContain('无可提取文本的页码：2')
    expect(container.textContent).not.toContain('first.md')
    expect(workspaceFiles).toHaveBeenLastCalledWith('ws-alpha', 25, 25, expect.any(AbortSignal))
    const alphaRequest = workspaceFiles.mock.lastCall?.[3]
    await renderSettings(beta)
    expect(alphaRequest?.aborted).toBe(true)
    expect(selectTrigger().getAttribute('data-selected-value')).toBe('ws-beta')
    await pickWorkspace('ws-alpha')
    expect(selectTrigger().getAttribute('data-selected-value')).toBe('ws-alpha')
    await pickWorkspace('ws-beta')
    expect(selectTrigger().getAttribute('data-selected-value')).toBe('ws-beta')
    expect(container.textContent).toContain('first.md')
    expect(container.textContent).not.toContain('last.pdf')
    const syncButton = [...container.querySelectorAll('button')].find(button => button.textContent === zh.syncButton)
    assert(syncButton)
    await act(async () => { syncButton.click() })
    expect(syncWorkspace).toHaveBeenCalledExactlyOnceWith('ws-beta', undefined, expect.any(AbortSignal))
    const query = container.querySelector<HTMLInputElement>('input[type="search"]')
    assert(query)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(query, 'workspace needle')
      query.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const form = query.form
    assert(form)
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(searchWorkspaceIndex).toHaveBeenCalledExactlyOnceWith('ws-beta', 'workspace needle', expect.any(AbortSignal))
    expect(container.textContent).toContain('本次使用关键词匹配。')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it.each(['pdf', 'xlsx'] as const)('updates and removes only the displayed RAGLite %s revision', async (format) => {
    const sessionId = SessionId('raglite-file-actions')
    const registered = workspaces(sessionId, '/repo/alpha', 'ws-alpha')
    const sha256 = 'a'.repeat(64)
    const revisionId = '2cb7973c-df2d-4ae5-b067-e727f53af052'
    const file = { path: 'report.' + format, sha256, revisionId, format, size: 8, status: 'indexed' as const, chunkCount: 1 }
    const workspaceFiles = vi.fn().mockResolvedValue({ total: 1, offset: 0, undocumentedOversizedCount: 0, items: [file] })
    const uploadWorkspaceFile = vi.fn<SettingsProps['uploadWorkspaceFile']>()
      .mockResolvedValueOnce({ kind: 'rejected', code: 'knowledge/upload-failed' })
      .mockResolvedValue({ kind: 'saved', path: file.path, fileStatus: 'indexed' })
    const removeWorkspaceOriginal = vi.fn().mockResolvedValue(undefined)
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeSettings t={formatZh} useSettingsSession={select => select(sessionId)}
        useWorkspaces={select => select(registered)}
        workspaceStatus={vi.fn().mockResolvedValue({ ...statusFor('/repo/alpha', 1), raglite: true })}
        workspaceFiles={workspaceFiles} removeWorkspaceOriginal={removeWorkspaceOriginal}
        uploadWorkspaceFile={uploadWorkspaceFile} syncWorkspace={vi.fn()} searchWorkspaceIndex={vi.fn()}
        {...unavailableEmbedding} />)
    })
    const input = container.querySelector<HTMLInputElement>(`input[type="file"][aria-label="更新 ${file.path} 的版本"]`)
    assert(input)
    const replacement = new File(['contents'], file.path)
    await act(async () => {
      Object.defineProperty(input, 'files', { configurable: true, value: [replacement] })
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(uploadWorkspaceFile).toHaveBeenCalledWith('ws-alpha', replacement, expect.any(AbortSignal), expect.any(Function),
      { sha256, revisionId })
    const click = async (label: string) => {
      const button = [...container.querySelectorAll('button')].find(item => item.textContent === label)
      assert(button)
      await act(async () => { button.click() })
    }
    await click('重试更新')
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(2)
    await click('移除')
    expect(removeWorkspaceOriginal).not.toHaveBeenCalled()
    await click('确认移除')
    expect(removeWorkspaceOriginal).toHaveBeenCalledWith('ws-alpha', file.path, sha256, revisionId, expect.any(AbortSignal))
    expect(workspaceFiles.mock.calls.length).toBeGreaterThan(1)
  })

  it('opens only verified citations in the original Session and cancels a preview on workspace revocation', async () => {
    const sessionId = SessionId('raglite-original')
    const workspace = workspaces(sessionId, '/repo/alpha', 'ws-alpha')
    const source = { workspaceId: 'ws-alpha', path: '政策/2026#修订.pdf', sha256: 'a'.repeat(64),
      revisionId: '2cb7973c-df2d-4ae5-b067-e727f53af052', page: 2, format: 'pdf' }
    const controller = Promise.withResolvers<Response>()
    const fetchOriginal = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new Uint8Array([37, 80, 68, 70]), {
      headers: { 'content-type': 'application/pdf' },
    })).mockResolvedValueOnce(new Response(null, { status: 403 })).mockImplementationOnce(() => controller.promise)
    const renderOriginal = vi.fn<Parameters<typeof KnowledgeTurnCitations>[0]['renderOriginal']>(async () => ({ width: 600, height: 900 }))
    vi.stubGlobal('fetch', fetchOriginal)
    const dialogPrototype = HTMLDialogElement.prototype
    const previousShow = Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal')
    const previousClose = Object.getOwnPropertyDescriptor(dialogPrototype, 'close')
    Object.defineProperty(dialogPrototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true } })
    Object.defineProperty(dialogPrototype, 'close', { configurable: true, value(this: HTMLDialogElement) {
      this.open = false
      this.dispatchEvent(new Event('close'))
    } })
    root = createRoot(container)
    const result = {
      kind: 'tool-result', seq: 2, time: 0, callId: 'read-1', name: 'avenlo_kb_read', args: { get: () => undefined } as never,
      call: { name: 'avenlo_kb_read', argsRaw: '{}' }, callTime: 0, isError: false, subCalls: [],
      content: [{ type: 'text', text: JSON.stringify({ avenloKnowledgeCitations: [{ ...source, page: 3 }] }) }],
      meta: { avenloKnowledgeCitations: [source, source, { ...source, workspaceId: 'ws-beta' },
        { ...source, page: 0 }, { ...source, path: '../invalid.pdf' }, { ...source, format: 'docx' },
        { ...source, revisionId: undefined, page: 4 }, { ...source, revisionId: 'malformed', page: 5 }] },
    } satisfies ToolCallBlock
    const extraResult = { ...result, seq: 5, meta: { avenloKnowledgeCitations: [{ ...source, page: 6 }] } }
    const dataByKind: { [K in ChatNodeKind]?: readonly ChatNode<K>['data'][] } = {
      'tool-call': [{ root: result }, { root: extraResult }],
    }
    const snapshot: ChatSnapshot = { ...EMPTY_CHAT_SNAPSHOT, nodes: { ...EMPTY_CHAT_SNAPSHOT.nodes,
      turnDataSource<K extends ChatNodeKind>(turn: number, kind: K) {
        expect(turn).toBe(1)
        expect(kind).toBe('tool-call')
        return { getSnapshot: () => dataByKind[kind] ?? [], subscribe: () => () => {} }
      },
    } }
    async function render(list: WorkspaceState, active: string | undefined = sessionId): Promise<void> {
      await act(async () => {
        root?.render(<KnowledgeTurnCitations t={formatZh} sessionId={sessionId} seq={4}
          turn={{ turn: 1, status: 'closed', start: undefined, end: undefined, steps: [],
            data: { get: () => ({ closing: { status: 'settled', finalNode: { seq: 4 } } }) } as never }}
          useSession={sessionHook(sessionId)} useWorkspaces={select => select(list)} useChat={select => select(snapshot)}
          useActiveSession={select => select(active)} renderOriginal={renderOriginal} />)
      })
    }
    try {
      await render(workspace, 'another-session')
      expect(container.querySelector('button')).toBeNull()
      await render(workspace)
      expect(container.querySelectorAll('button')).toHaveLength(1)
      const button = container.querySelector('button')
      assert(button)
      expect(button.textContent).toBe('2026#修订.pdf · 第 2 页')
      await act(async () => { button.click() })
      const [url, init] = fetchOriginal.mock.calls[0] ?? []
      assert(url !== undefined)
      const resolved = new URL(typeof url === 'string' || url instanceof URL ? url : url.url, 'https://harness.invalid/web/')
      expect(resolved.pathname).toBe('/web/api/avenlo/knowledge/original')
      expect(Object.fromEntries(resolved.searchParams)).toEqual({ workspaceId: source.workspaceId, path: source.path,
        sha256: source.sha256, revisionId: source.revisionId, sessionId })
      expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
      expect(renderOriginal).toHaveBeenCalledWith(
        new Uint8Array([37, 80, 68, 70]), 2, expect.any(HTMLCanvasElement), expect.any(AbortSignal),
      )
      expect(container.querySelector('canvas[data-knowledge-pdf-page="2"]')?.hasAttribute('hidden')).toBe(false)
      await act(async () => { container.querySelector<HTMLButtonElement>('dialog button')?.click() })
      expect(container.querySelector('dialog')).toBeNull()
      await act(async () => { button.click() })
      expect(container.querySelector('dialog [role="alert"]')?.textContent).toContain('无法打开这个版本')
      expect(renderOriginal).toHaveBeenCalledTimes(1)
      await act(async () => { container.querySelector<HTMLButtonElement>('dialog [role="alert"] + button')?.click() })
      await render({ ...workspace, items: [] })
      expect(fetchOriginal.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
      await act(async () => {
        controller.resolve(new Response(new Uint8Array([37, 80, 68, 70]), { headers: { 'content-type': 'application/pdf' } }))
      })
      expect(renderOriginal).toHaveBeenCalledTimes(1)
      expect(container.querySelector('dialog')).toBeNull()
    } finally {
      if (previousShow === undefined) Reflect.deleteProperty(dialogPrototype, 'showModal')
      else Object.defineProperty(dialogPrototype, 'showModal', previousShow)
      if (previousClose === undefined) Reflect.deleteProperty(dialogPrototype, 'close')
      else Object.defineProperty(dialogPrototype, 'close', previousClose)
      vi.unstubAllGlobals()
    }
  })

  it('uploads to the selected workspace, reports each outcome, and refreshes committed counts and files', async () => {
    const sessionId = SessionId('upload-settings')
    const initial = workspaces(sessionId, '/repo/alpha', 'ws-alpha')
    const registered = { ...initial, items: [...initial.items, ...workspaces(sessionId, '/repo/beta', 'ws-beta').items] }
    const workspaceStatus = vi.fn<SettingsProps['workspaceStatus']>()
      .mockResolvedValueOnce(statusFor('/repo/beta', 0))
      .mockResolvedValue({ ...statusFor('/repo/beta', 1), lastSyncedAt: '2026-11-21T10:00:00.000Z' })
    const article = { path: 'research.md', format: 'text' as const, size: 8, status: 'indexed' as const, chunkCount: 1 }
    const workspaceFiles = vi.fn<SettingsProps['workspaceFiles']>()
      .mockResolvedValueOnce({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] })
      .mockResolvedValue({ total: 1, offset: 0, undocumentedOversizedCount: 0, items: [article] })
    const uploadWorkspaceFile = vi.fn<SettingsProps['uploadWorkspaceFile']>()
      .mockResolvedValueOnce({ kind: 'saved', path: article.path, fileStatus: 'indexed' })
      .mockResolvedValueOnce({ kind: 'saved', path: 'scanned.pdf', fileStatus: 'ocr_required' })
      .mockResolvedValueOnce({ kind: 'saved', path: 'saved.pdf', fileStatus: null })
      .mockResolvedValueOnce({ kind: 'saved', path: 'mixed.pdf', fileStatus: 'indexed', partialOcr: true })
      .mockRejectedValueOnce(new Error('synthetic carrier disconnected'))
      .mockResolvedValueOnce({ kind: 'rejected', code: 'knowledge/name-conflict' })
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeSettings t={formatZh} useSettingsSession={select => select(undefined)}
        useWorkspaces={select => select(registered)} workspaceStatus={workspaceStatus} workspaceFiles={workspaceFiles}
        uploadWorkspaceFile={uploadWorkspaceFile} syncWorkspace={vi.fn()} searchWorkspaceIndex={vi.fn()}
        {...unavailableEmbedding} />)
    })
    expect(container.querySelector('input[type="file"]')).toBeNull()
    const selector = container.querySelector<HTMLButtonElement>('#knowledge-workspace-select')
    assert(selector)
    await act(async () => { selector.click() })
    const betaOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'ws-beta')
    assert(betaOption)
    await act(async () => { betaOption.click() })
    const picker = container.querySelector<HTMLInputElement>('input[type="file"][aria-label="上传文档"]')
    assert(picker)
    const files = ['research.md', 'scanned.pdf', 'saved.pdf', 'mixed.pdf', 'interrupted.pdf', 'duplicate.md']
      .map(name => new File(['contents'], name))
    await act(async () => {
      Object.defineProperty(picker, 'files', { value: files })
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(uploadWorkspaceFile.mock.calls.map(([id, file]) => [id, file])).toEqual(files.map(file => ['ws-beta', file]))
    expect(container.textContent).toContain('已收录 1 份文档')
    expect(container.querySelector('[aria-label="文件明细"]')?.textContent).toContain('research.md')
    expect(container.textContent).toContain('scanned.pdf')
    expect(container.textContent).toContain('扫描件需要 OCR')
    expect(container.textContent).toContain('原件已保存，索引暂未更新')
    expect(container.textContent).toContain('部分页需要 OCR')
    expect(container.textContent).toContain('无法确认导入结果')
    expect(container.textContent).not.toContain('synthetic carrier disconnected')
    expect(container.textContent).toContain('同名文件已存在')
  })

  it('aborts in-flight uploads on explicit cancellation or workspace change and skips remaining files', async () => {
    const sessionId = SessionId('upload-settings-cancel')
    const initial = workspaces(sessionId, '/repo/alpha', 'ws-alpha')
    const registered = { ...initial, items: [...initial.items, ...workspaces(sessionId, '/repo/beta', 'ws-beta').items] }
    const first = Promise.withResolvers<Awaited<ReturnType<SettingsProps['uploadWorkspaceFile']>>>()
    const second = Promise.withResolvers<Awaited<ReturnType<SettingsProps['uploadWorkspaceFile']>>>()
    const uploadWorkspaceFile = vi.fn<SettingsProps['uploadWorkspaceFile']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeSettings t={formatZh} useSettingsSession={select => select(sessionId)}
        useWorkspaces={select => select(registered)} workspaceStatus={vi.fn().mockResolvedValue(null)}
        workspaceFiles={vi.fn()} uploadWorkspaceFile={uploadWorkspaceFile}
        syncWorkspace={vi.fn()} searchWorkspaceIndex={vi.fn()} {...unavailableEmbedding} />)
    })
    const pick = async (name: string) => {
      const picker = container.querySelector<HTMLInputElement>('input[type="file"]')
      assert(picker)
      await act(async () => {
        Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['contents'], name), new File(['more'], 'queued.md')] })
        picker.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    await pick('cancelled.md')
    const progress = container.querySelector('progress')
    assert(progress)
    expect(progress.hasAttribute('value')).toBe(false)
    await act(async () => { uploadWorkspaceFile.mock.calls[0]?.[3]?.({ loaded: 8 }) })
    expect(progress.value).toBe(8)
    expect(container.textContent).toContain('等待保存和索引 cancelled.md')
    const cancel = [...container.querySelectorAll('button')].find(button => button.textContent === '停止上传')
    assert(cancel)
    await act(async () => { cancel.click() })
    expect(uploadWorkspaceFile.mock.calls[0]?.[2].aborted).toBe(true)
    await act(async () => { first.resolve({ kind: 'saved', path: 'cancelled.md', fileStatus: 'indexed' }) })
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('已停止上传')
    expect(container.textContent).not.toContain('cancelled.md')

    await pick('switched.md')
    const selector = container.querySelector<HTMLButtonElement>('#knowledge-workspace-select')
    assert(selector)
    await act(async () => { selector.click() })
    const betaOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(item => item.textContent?.trim() === 'ws-beta')
    assert(betaOption)
    await act(async () => { betaOption.click() })
    expect(uploadWorkspaceFile.mock.calls[1]?.[0]).toBe('ws-alpha')
    expect(uploadWorkspaceFile.mock.calls[1]?.[2].aborted).toBe(true)
    await act(async () => { second.resolve({ kind: 'saved', path: 'switched.md', fileStatus: 'indexed' }) })
    expect(uploadWorkspaceFile).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('switched.md')
  })

  it('explains how to open a workspace and renders OCR notices, skipped files, and Sync once associated', async () => {
    const emptyWorkspaces: WorkspaceState = {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }
    const associatedWorkspaces: WorkspaceState = {
      items: [
        {
          workspaceId: brandString<WorkspaceId>('ws-1'),
          defaultEnvironmentId: brandString<EnvironmentId>('env:ws-1'),
          path: '/Users/dev/projects/avenlo-docs',
          title: 'avenlo-docs',
          sessionIds: [SessionId('sess-ws-1')],
          createdAt: '2026-11-17T00:00:00.000Z',
          updatedAt: '2026-11-17T00:00:00.000Z',
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }

    const statusFn = vi.fn(async (sid: string): Promise<KnowledgeStatus | null> => {
      if (sid !== 'sess-ws-1') return null
      return {
        workspaceRoot: '/Users/dev/projects/avenlo-docs',
        workspaceHash: 'abcdef1234567890abcdef12',
        indexedFileCount: 5,
        ocrRequiredFiles: [
          { path: 'scans/lecture1.pdf', diagnostic: 'PDF 无可提取文本层' },
        ],
        errorFiles: [],
        skippedLargeFiles: 2,
        totalChunks: 38,
        lastSyncedAt: '2026-11-17T02:00:00.000Z',
      }
    })

    const syncFn = vi.fn(async (): Promise<KnowledgeSyncSummary> => ({
      workspaceRoot: '/Users/dev/projects/avenlo-docs',
      workspaceHash: 'abcdef1234567890abcdef12',
      added: ['notes/new.md'],
      updated: [],
      removed: [],
      unchangedCount: 5,
      ocrRequired: [{ path: 'scans/lecture1.pdf', diagnostic: 'PDF 无可提取文本层' }],
      errors: [],
      skippedLargeFiles: 2,
      indexedFileCount: 6,
      totalChunks: 42,
      syncedAt: '2026-11-17T03:00:00.000Z',
    }))

    root = createRoot(container)

    // 1. An unassociated session gives a way to understand how to attach a workspace.
    await act(async () => {
      root!.render(
        <KnowledgeEntry
          sessionId={SessionId('sess-no-ws')}
          useSession={sessionHook(SessionId('sess-no-ws'))}
          useSessions={sessionCatalogHook()}
          useWorkspaces={selector => selector(emptyWorkspaces)}
          t={formatZh}
          status={statusFn}
          sync={syncFn}
        />,
      )
    })
    const unattached = container.querySelector<HTMLButtonElement>('[data-avenlo-knowledge-entry] button')
    if (!unattached) throw new Error('Missing workspace knowledge entry')
    await act(async () => { unattached.click() })
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('打开工作区文件夹')
    expect(document.body.querySelector<HTMLButtonElement>('[role="dialog"] button')?.disabled).toBe(true)
    expect(syncFn).not.toHaveBeenCalled()

    // 2. Workspace-associated session renders capsule, OCR dot, popover details, and Sync refresh action
    await act(async () => {
      root!.render(
        <KnowledgeEntry
          sessionId={SessionId('sess-ws-1')}
          useSession={sessionHook(SessionId('sess-ws-1'))}
          useSessions={sessionCatalogHook()}
          useWorkspaces={selector => selector(associatedWorkspaces)}
          t={formatZh}
          status={statusFn}
          sync={syncFn}
        />,
      )
    })

    const capsuleBtn = container.querySelector('button')
    expect(capsuleBtn).not.toBeNull()
    expect(capsuleBtn?.textContent).toContain('知识库 5')
    expect(container.querySelector('[data-ocr-indicator]')).not.toBeNull()

    await act(async () => {
      capsuleBtn!.click()
    })

    // Rendered into document.body portal rather than inside the clipped header wrapper
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    const dialog = document.body.querySelector<HTMLDivElement>('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.style.left).not.toBe('')
    expect(dialog?.style.top).not.toBe('')
    expect(dialog?.textContent).toContain('avenlo-docs')
    expect(dialog?.textContent).toContain('已收录 5 份文档 · 38 处文档切分')
    expect(dialog?.textContent).toContain('已跳过超大文件：2 个')
    expect(dialog?.textContent).toContain('scans/lecture1.pdf')

    const syncButton = Array.from(dialog!.querySelectorAll('button')).find(btn => btn.textContent?.includes('同步刷新'))
    expect(syncButton).toBeDefined()

    // Pointerdown inside the portaled dialog keeps it open
    await act(async () => {
      dialog!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    await act(async () => {
      syncButton!.click()
    })
    expect(syncFn).toHaveBeenCalledWith('sess-ws-1', expect.any(AbortSignal))
    expect(dialog?.textContent).toContain('已收录 6 份文档 · 42 处文档切分')
    expect(dialog?.textContent).toContain('新增 1')

    // Outside pointerdown closes the portaled popover
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    // Reopen and verify Escape dismisses cleanly and restores focus to the trigger capsule
    await act(async () => {
      capsuleBtn!.click()
    })
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(capsuleBtn)

    // Near-edge adaptive placement: capsule near left/bottom flips/clamps within viewport bounds
    const origInnerWidth = window.innerWidth
    const origInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 })
    vi.spyOn(capsuleBtn!, 'getBoundingClientRect').mockReturnValue({
      left: 8,
      right: 88,
      top: 350,
      bottom: 378,
      width: 80,
      height: 28,
      x: 8,
      y: 350,
      toJSON: () => ({}),
    })
    try {
      await act(async () => {
        capsuleBtn!.click()
      })
      const anchoredDialog = document.body.querySelector<HTMLDivElement>('[role="dialog"]')
      expect(anchoredDialog).not.toBeNull()
      // align='start' near left edge keeps left=8 (or >= margin when panel width > 0), side='top' sits above anchor
      expect(Number.parseFloat(anchoredDialog!.style.left)).toBe(8)
      expect(Number.parseFloat(anchoredDialog!.style.top)).toBeLessThan(350)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origInnerHeight })
      vi.restoreAllMocks()
    }
  })

  it('follows a verified workspace while the restored Session Agent is still cold', async () => {
    const sessionId = SessionId('restored-session')
    const path = '/repo/handbook'
    const workspaceId = 'restored-workspace'
    const status = vi.fn<KnowledgeEntryInjected['status']>().mockRejectedValue(new Error('不是当前存活的根会话 Agent'))
    const watchWorkspaceStatus = vi.fn(async function* (_workspaceId: string, _signal: AbortSignal) {
      yield statusFor(path, 2)
    })
    const workspaceProps = {
      useSessions: sessionCatalogHook(sessionId, path),
      workspaceActions: {
        status: vi.fn<KnowledgeEntryInjected['status']>(),
        watchStatus: watchWorkspaceStatus,
        sync: vi.fn<KnowledgeEntryInjected['sync']>(),
      },
    }
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeEntry
        {...workspaceProps}
        sessionId={sessionId} useSession={sessionHook(sessionId)}
        useWorkspaces={selector => selector(workspaces(sessionId, path, workspaceId))}
        t={formatZh} status={status} sync={vi.fn<KnowledgeEntryInjected['sync']>()}
      />)
    })
    expect(container.textContent).toContain(formatZh('capsuleIndexed', { count: 2 }))
    expect(watchWorkspaceStatus).toHaveBeenCalledWith(workspaceId, expect.any(AbortSignal))
    expect(status).not.toHaveBeenCalled()
  })

  it('shows a verified workspace failure without switching to the Session index', async () => {
    const sessionId = SessionId('restored-workspace-error')
    const path = '/repo/handbook'
    const status = vi.fn<KnowledgeEntryInjected['status']>()
    const watchWorkspaceStatus = vi.fn<NonNullable<KnowledgeEntryInjected['watchStatus']>>(async function* () {
      await Promise.resolve()
      if (path.length === 0) yield statusFor(path, 0)
      throw new Error('workspace access denied')
    })
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeEntry
        sessionId={sessionId} useSession={sessionHook(sessionId)} useSessions={sessionCatalogHook(sessionId, path)}
        useWorkspaces={selector => selector(workspaces(sessionId, path, 'restricted-workspace'))}
        t={formatZh} status={status} sync={vi.fn()}
        workspaceActions={{ status: vi.fn(), watchStatus: watchWorkspaceStatus, sync: vi.fn() }}
      />)
    })
    expect(container.textContent).toContain(formatZh('statusUnavailable'))
    await act(async () => { container.querySelector('button')?.click() })
    const alertText = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alertText).toContain(zh.errorAccessDenied)
    expect(alertText).not.toContain('workspace access denied')
    expect(status).not.toHaveBeenCalled()
  })

  it('shows a failed nonblank status and retries explicitly without duplicating a read on open', async () => {
    const sessionId = SessionId('kb-error')
    const path = '/work/error'
    const status = vi.fn<KnowledgeEntryInjected['status']>()
      .mockRejectedValueOnce(new Error('synthetic status failure'))
      .mockResolvedValue(statusFor(path, 7))
    const workspaceStatus = vi.fn<KnowledgeEntryInjected['status']>()
    root = createRoot(container)
    await act(async () => {
      root?.render(<KnowledgeEntry
        sessionId={sessionId} useSession={sessionHook(sessionId)} useSessions={sessionCatalogHook(sessionId, '/work/actual')}
        useWorkspaces={selector => selector(workspaces(sessionId, path))}
        workspaceActions={{ status: workspaceStatus, sync: vi.fn() }}
        t={formatZh} status={status} sync={vi.fn()}
      />)
    })
    expect(container.textContent).toContain('状态不可用')
    await act(async () => { container.querySelector('button')?.click() })
    expect(status).toHaveBeenCalledTimes(1)
    const statusAlertText = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(statusAlertText).toContain(zh.errorUnexpected)
    expect(statusAlertText).not.toContain('synthetic status failure')
    const retry = [...document.body.querySelectorAll('button')].find(button => button.textContent === '重试状态')
    expect(retry).toBeDefined()
    await act(async () => { retry?.click() })
    expect(status).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('知识库 7')
    expect(workspaceStatus).not.toHaveBeenCalled()
  })

  it('applies background index updates and ignores older workspace frames after switching', async () => {
    const sessionId = SessionId('kb-current')
    const oldPath = '/work/old', nextPath = '/work/new'
    const oldUpdate = Promise.withResolvers<KnowledgeStatus>()
    const newUpdate = Promise.withResolvers<KnowledgeStatus>()
    const status = vi.fn<KnowledgeEntryInjected['status']>().mockResolvedValue(null)
    const watchStatus = vi.fn<NonNullable<KnowledgeEntryInjected['watchStatus']>>()
      .mockImplementationOnce(async function * () { yield statusFor(oldPath, 1); yield await oldUpdate.promise })
      .mockImplementationOnce(async function * () { yield statusFor(nextPath, 2); yield await newUpdate.promise })
    const sync = vi.fn<KnowledgeEntryInjected['sync']>()
    root = createRoot(container)
    const render = (path: string) => root?.render(<KnowledgeEntry
      sessionId={sessionId} useSession={sessionHook(sessionId)} useWorkspaces={selector => selector(workspaces(sessionId, path))}
      useSessions={sessionCatalogHook()}
      t={formatZh} status={status} watchStatus={watchStatus} sync={sync}
    />)
    await act(async () => { render(oldPath) })
    expect(container.textContent).toContain('知识库 1')
    await act(async () => { render(nextPath) })
    expect(container.textContent).toContain('知识库 2')
    expect(watchStatus.mock.calls[0]?.[1]?.aborted).toBe(true)
    await act(async () => { oldUpdate.resolve(statusFor(oldPath, 9)); newUpdate.resolve(statusFor(nextPath, 3)) })
    expect(container.textContent).toContain('知识库 3')
    expect(status).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
  })

  it('shows indexed files and cited search matches, and cancels a pending search on close or workspace switch', async () => {
    const sessionId = SessionId('kb-probe'), oldPath = '/work/old', newPath = '/work/new'
    const initial = {
      ...statusFor(oldPath, 1), lastSyncedAt: '2026-11-19T00:00:00.000Z',
      indexedFiles: [{ path: 'reference.md', format: 'text' as const, chunkCount: 2 }],
    }
    const late = Promise.withResolvers<Awaited<ReturnType<NonNullable<KnowledgeEntryInjected['searchIndex']>>>>()
    const hit = { path: 'reference.md', format: 'text' as const, startLine: 2, endLine: 4,
      sha256: 'a'.repeat(64), score: 1, snippet: '合成检索命中' }
    const found = { workspaceRoot: oldPath, autoSynced: false, totalHits: 1, hits: [hit] }
    const searchIndex = vi.fn<NonNullable<KnowledgeEntryInjected['searchIndex']>>()
      .mockResolvedValueOnce(found).mockReturnValue(late.promise)
    const status = vi.fn<KnowledgeEntryInjected['status']>().mockResolvedValue(initial)
    const sync = vi.fn<KnowledgeEntryInjected['sync']>()
    root = createRoot(container)
    const render = (path: string) => root?.render(<KnowledgeEntry
      sessionId={sessionId} useSession={sessionHook(sessionId)} useWorkspaces={selector => selector(workspaces(sessionId, path))}
      useSessions={sessionCatalogHook()}
      t={formatZh} status={status} searchIndex={searchIndex} sync={sync}
    />)
    const toggle = async () => act(async () => { container.querySelector('button')?.click() })
    const openWithQuery = async (query: string) => act(async () => {
      window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
        detail: { sessionId, open: true, query },
      }))
    })
    const submit = async (query: string) => {
      const field = document.querySelector<HTMLInputElement>('input[type="search"]')
      expect(field).not.toBeNull()
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, query)
        field?.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { field?.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    }
    await act(async () => { render(oldPath) })
    await toggle()
    expect(document.querySelector('[role="dialog"]')?.querySelector('input[type="search"]')).not.toBeNull()
    await openWithQuery('关键词')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('合成检索命中')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2–4')
    await submit('继续检索')
    const closed = searchIndex.mock.calls[1]?.[2]
    expect(closed?.aborted).toBe(false)
    await toggle()
    expect(closed?.aborted).toBe(true)
    await openWithQuery('切换工作区')
    const switched = searchIndex.mock.calls[2]?.[2]
    expect(switched?.aborted).toBe(false)
    status.mockResolvedValue({ ...statusFor(newPath, 0), lastSyncedAt: null })
    await act(async () => { render(newPath) })
    expect(switched?.aborted).toBe(true)
    await act(async () => { late.resolve(found); await late.promise })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await toggle()
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('new')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('reference.md')
    expect(sync).not.toHaveBeenCalled()
  })

  it('opens PDF original citation preview from header popover search when renderOriginal is provided', async () => {
    const sessionId = SessionId('kb-header-cite')
    const path = '/work/citable'
    const sha256 = 'c'.repeat(64)
    const revisionId = '11111111-1111-4111-8111-111111111111'
    const status = vi.fn<KnowledgeEntryInjected['status']>().mockResolvedValue({
      ...statusFor(path, 1),
      raglite: true,
      lastSyncedAt: '2026-11-22T00:00:00.000Z',
    })
    const searchIndex = vi.fn<NonNullable<KnowledgeEntryInjected['searchIndex']>>().mockResolvedValue({
      workspaceRoot: path,
      autoSynced: false,
      totalHits: 1,
      hits: [{ path: '.avenlo/knowledge/handbook.pdf', format: 'pdf', page: 2, sha256, revisionId, score: 1, snippet: '第2页正文' }],
      avenloKnowledgeCitations: [{
        workspaceId: 'ws-citable',
        path: '.avenlo/knowledge/handbook.pdf',
        sha256,
        revisionId,
        page: 2,
        format: 'pdf',
      }],
    })
    const renderOriginal = vi.fn(async () => ({ width: 320, height: 480 }))
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([37, 80, 68, 70]), {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    }))
    vi.stubGlobal('fetch', fetchSpy)
    HTMLDialogElement.prototype.showModal = vi.fn()
    HTMLDialogElement.prototype.close = vi.fn()
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(<KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, path)}
          useWorkspaces={selector => selector(workspaces(sessionId, path, 'ws-citable'))}
          t={formatZh}
          status={status}
          sync={vi.fn()}
          renderOriginal={renderOriginal}
          workspaceActions={{ status, searchIndex, sync: vi.fn() }}
        />)
      })
      await act(async () => {
        window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
          detail: { sessionId, open: true, query: '正文' },
        }))
      })
      const field = document.querySelector<HTMLInputElement>('input[type="search"]')
      expect(field).not.toBeNull()
      const citeBtn = [...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('handbook.pdf · 第 2 页'))
      expect(citeBtn).toBeDefined()
      await act(async () => { citeBtn?.click() })
      expect(fetchSpy).toHaveBeenCalledOnce()
      const requestArg = fetchSpy.mock.calls[0]?.[0]
      const requestUrl = typeof requestArg === 'string'
        ? requestArg
        : requestArg instanceof URL
          ? requestArg.href
          : requestArg?.url ?? ''
      expect(requestUrl).toContain('workspaceId=ws-citable')
      expect(requestUrl).toContain(`sessionId=${sessionId}`)
      expect(renderOriginal).toHaveBeenCalledOnce()
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('renders Local PDF OCR settings across empty and bound workspaces without external RagflowSettings', async () => {
    const sessionId = SessionId('ocr-settings-page')
    const registered = workspaces(sessionId, '/repo/alpha', 'ws-alpha')
    const profileStore = createSnapshotStore({
      status: 'ready' as const,
      value: {} satisfies KnowledgeProfileConfig,
      base: {},
      user: {},
      writable: true,
      revision: 8,
    })
    const mutate = vi.fn<ConfigForm<KnowledgeProfileConfig>['mutate']>().mockResolvedValue(true)
    const profile: ConfigForm<KnowledgeProfileConfig> = {
      getSnapshot: () => profileStore.getSnapshot(),
      subscribe: listener => profileStore.subscribe(listener),
      mutate,
      set: vi.fn(),
      unset: vi.fn(),
    }
    const ocr = createOcrSettings(profile)
    root = createRoot(container)

    function Harness({ list }: { readonly list: WorkspaceState }) {
      return (
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={select => select(sessionId)}
          useWorkspaces={select => select(list)}
          workspaceStatus={vi.fn().mockResolvedValue(statusFor('/repo/alpha', 0))}
          workspaceFiles={vi.fn().mockResolvedValue({ total: 0, offset: 0, undocumentedOversizedCount: 0, items: [] })}
          uploadWorkspaceFile={vi.fn()}
          syncWorkspace={vi.fn()}
          searchWorkspaceIndex={vi.fn()}
          {...unavailableEmbedding}
          ocr={ocr.actions}
          useOcrSettings={selector => selector(useSyncExternalStore(
            listener => ocr.store.subscribe(listener),
            () => ocr.store.getSnapshot(),
          ))}
        />
      )
    }

    try {
      const emptyWorkspaces: WorkspaceState = { ...registered, items: [] }
      await act(async () => { root?.render(<Harness list={emptyWorkspaces} />) })
      await vi.waitFor(() => {
        expect(container.querySelector('#knowledge-ocr-runtime-directory')).not.toBeNull()
      })
      expect(container.textContent).toContain(zh.ocrSettingsTitle)
      expect(container.textContent).toContain(zh.ocrSettingsUnconfigured)
      expect(container.querySelector(`section[aria-label="${zh.ragflowTitle}"]`)).toBeNull()
      expect(container.textContent).not.toContain(zh.ragflowRemoteOnlyHint)
      expect(container.textContent).not.toContain(zh.ragflowEndpoint)
      expect(container.textContent).not.toContain(zh.ragflowDisableButton)

      await act(async () => { root?.render(<Harness list={registered} />) })
      await vi.waitFor(() => {
        expect(container.querySelector('#knowledge-ocr-model-directory')).not.toBeNull()
      })
      expect(container.querySelector('#knowledge-ocr-runtime-directory')).not.toBeNull()
      expect(container.textContent).toContain(zh.ocrSettingsTitle)
      expect(container.textContent).toContain(zh.ocrSettingsUnconfigured)
      expect(container.querySelector(`section[aria-label="${zh.ragflowTitle}"]`)).toBeNull()
      expect(container.textContent).not.toContain(zh.ragflowRemoteOnlyHint)
      expect(container.textContent).not.toContain(zh.ragflowEndpoint)
      expect(container.textContent).not.toContain(zh.ragflowDisableButton)
    } finally {
      ocr.dispose()
    }
  })

  it('renders global library PDF citations in KnowledgeTurnCitations when no workspace is bound while rejecting orphaned workspace citations', async () => {
    const sessionId = SessionId('global-cite-turn')
    const libraryId = '66666666-6666-4666-8666-666666666666'
    const revisionId = '77777777-7777-4777-8777-777777777777'
    const sha256 = 'd'.repeat(64)
    const emptyWorkspaces: WorkspaceState = {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }
    const globalSource = {
      workspaceId: '',
      libraryId,
      path: '.avenlo/knowledge/global-guide.pdf',
      sha256,
      revisionId,
      page: 2,
      format: 'pdf' as const,
    }
    const orphanedWorkspaceSource = {
      ...globalSource,
      workspaceId: 'ws-alpha',
      page: 5,
    }
    const result = {
      kind: 'tool-result',
      seq: 2,
      time: 0,
      callId: 'search-global-1',
      name: 'avenlo_kb_search',
      args: { get: () => undefined } as never,
      call: { name: 'avenlo_kb_search', argsRaw: '{}' },
      callTime: 0,
      isError: false,
      subCalls: [],
      content: [],
      meta: { avenloKnowledgeCitations: [globalSource, orphanedWorkspaceSource] },
    } satisfies ToolCallBlock
    const dataByKind: { [K in ChatNodeKind]?: readonly ChatNode<K>['data'][] } = {
      'tool-call': [{ root: result }],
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
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeTurnCitations
          t={formatZh}
          sessionId={sessionId}
          seq={4}
          turn={{
            turn: 1,
            status: 'closed',
            start: undefined,
            end: undefined,
            steps: [],
            data: { get: () => ({ closing: { status: 'settled', finalNode: { seq: 4 } } }) } as never,
          }}
          useSession={sessionHook(sessionId)}
          useWorkspaces={select => select(emptyWorkspaces)}
          useChat={select => select(snapshot)}
          useActiveSession={select => select(sessionId)}
          renderOriginal={vi.fn(async () => ({ width: 400, height: 600 }))}
        />,
      )
    })
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.textContent).toBe('global-guide.pdf · 第 2 页')
  })

  it('clears stale initial file-list alert automatically when recovery sync succeeds (Bug #4)', async () => {
    const sessionId = SessionId('kb-bug4-recovery')
    const registered = workspaces(sessionId, '/repo/gamma', 'ws-gamma')
    const workspaceFiles = vi.fn<SettingsProps['workspaceFiles']>()
      .mockRejectedValueOnce(new Error('initial list failed'))
      .mockResolvedValue({
        total: 1,
        offset: 0,
        undocumentedOversizedCount: 0,
        items: [{
          path: 'guide.pdf',
          sha256: 'b'.repeat(64),
          revisionId: 'rev-1',
          format: 'pdf',
          size: 16,
          status: 'indexed',
          chunkCount: 2,
        }],
      })
    const syncWorkspace = vi.fn<SettingsProps['syncWorkspace']>().mockResolvedValue({
      workspaceRoot: '/repo/gamma',
      workspaceHash: 'abcdef1234567890abcdef12',
      added: ['guide.pdf'],
      updated: [],
      removed: [],
      unchangedCount: 0,
      ocrRequired: [],
      errors: [],
      skippedLargeFiles: 0,
      indexedFileCount: 1,
      totalChunks: 2,
      syncedAt: '2026-11-27T00:00:00.000Z',
    })

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeSettings
          t={formatZh}
          useSettingsSession={select => select(sessionId)}
          useWorkspaces={select => select(registered)}
          workspaceStatus={vi.fn().mockResolvedValue(statusFor('/repo/gamma', 1))}
          workspaceFiles={workspaceFiles}
          uploadWorkspaceFile={vi.fn()}
          syncWorkspace={syncWorkspace}
          searchWorkspaceIndex={vi.fn()}
          {...unavailableEmbedding}
        />,
      )
    })

    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
    const syncButton = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.syncButton)
    assert(syncButton)
    await act(async () => { syncButton.click() })
    expect(syncWorkspace).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0)
    })
    expect(container.textContent).toContain('guide.pdf')
  })

  it('pre-fills a composer draft with file name and current page from the PDF preview header without auto-sending', async () => {
    const sessionId = SessionId('kb-pdf-ask-page')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      }),
    )
    const showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
    const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
    let dialogOpen = false
    HTMLDialogElement.prototype.showModal = function showModal() {
      dialogOpen = true
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close() {
      dialogOpen = false
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    }
    const renderOriginal = vi.fn(async (_data: Uint8Array<ArrayBuffer>, _page: number) => ({
      width: 480,
      height: 640,
      numPages: 5,
    }))
    const prefillDraft = vi.fn()
    try {
      root = createRoot(container)
      await act(async () => {
        root?.render(
          <KnowledgeCitations
            t={formatZh}
            sessionId={sessionId}
            renderOriginal={renderOriginal}
            prefillDraft={prefillDraft}
            citations={[{
              workspaceId: 'ws-alpha',
              path: 'notes/linear-algebra.pdf',
              sha256: 'c'.repeat(64),
              revisionId: 'rev-2',
              page: 2,
              format: 'pdf',
            }]}
          />,
        )
      })
      const openBtn = container.querySelector<HTMLButtonElement>('button')
      assert(openBtn)
      await act(async () => { openBtn.click() })
      expect(dialogOpen).toBe(true)

      // Turn to page 3 before clicking "围绕当前页提问"
      const nextBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfNextPage)
      assert(nextBtn)
      await act(async () => { nextBtn.click() })
      await vi.waitFor(() => {
        expect(renderOriginal).toHaveBeenLastCalledWith(expect.any(Uint8Array), 3, expect.any(HTMLCanvasElement), expect.any(AbortSignal))
      })

      const askBtn = container.querySelector<HTMLButtonElement>('[data-knowledge-pdf-ask-page]')
      assert(askBtn)
      expect(askBtn.textContent).toBe(zh.pdfAskCurrentPage)
      await act(async () => { askBtn.click() })

      expect(prefillDraft).toHaveBeenCalledTimes(1)
      expect(prefillDraft).toHaveBeenCalledWith(
        sessionId,
        formatZh('pdfAskCurrentPageDraft', { path: 'linear-algebra.pdf', page: 3 }),
      )
      expect(dialogOpen).toBe(false)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      if (showModalDescriptor !== undefined) {
        Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor)
      } else {
        Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
      }
      if (closeDescriptor !== undefined) {
        Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor)
      } else {
        Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
      }
      fetchMock.mockRestore()
    }
  })

  it('pre-fills study-suite shortcut drafts with live page number after paging and closes the preview without auto-sending', async () => {
    const sessionId = SessionId('kb-pdf-study-shortcuts')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      })
    ))
    const showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
    const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
    let dialogOpen = false
    HTMLDialogElement.prototype.showModal = function showModal() {
      dialogOpen = true
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close() {
      dialogOpen = false
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    }
    const renderOriginal = vi.fn(async (_data: Uint8Array<ArrayBuffer>, _page: number) => ({
      width: 480,
      height: 640,
      numPages: 6,
    }))
    const prefillDraft = vi.fn()
    const onAskCurrentPage = vi.fn()
    const cases = [
      {
        action: 'lab',
        label: zh.pdfStudyLab,
        steps: 1,
        expectedPage: 3,
        expectedDraft: '请基于《calculus-notes.pdf》第 3 页的核心概念，帮我做一个可交互实验台演示。',
      },
      {
        action: 'graph',
        label: zh.pdfStudyGraph,
        steps: 2,
        expectedPage: 4,
        expectedDraft: '请把《calculus-notes.pdf》第 4 页的核心结构与关系梳理到右侧思维/架构图里。',
      },
    ] as const
    try {
      root = createRoot(container)
      await act(async () => {
        root?.render(
          <KnowledgeCitations
            t={formatZh}
            sessionId={sessionId}
            renderOriginal={renderOriginal}
            prefillDraft={prefillDraft}
            citations={[{
              workspaceId: 'ws-alpha',
              path: 'notes/calculus-notes.pdf',
              sha256: 'd'.repeat(64),
              revisionId: 'rev-3',
              page: 2,
              format: 'pdf',
            }]}
          />,
        )
      })

      for (const [index, testCase] of cases.entries()) {
        const openBtn = container.querySelector<HTMLButtonElement>('button')
        assert(openBtn)
        await act(async () => { openBtn.click() })
        expect(dialogOpen).toBe(true)

        for (let step = 0; step < testCase.steps; step += 1) {
          const nextBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfNextPage)
          assert(nextBtn)
          await act(async () => { nextBtn.click() })
        }
        await vi.waitFor(() => {
          expect(renderOriginal).toHaveBeenLastCalledWith(
            expect.any(Uint8Array),
            testCase.expectedPage,
            expect.any(HTMLCanvasElement),
            expect.any(AbortSignal),
          )
        })

        // Existing "围绕当前页提问" button remains intact alongside the 3 study chips
        expect(container.querySelector<HTMLButtonElement>('[data-knowledge-pdf-ask-page]')?.textContent).toBe(zh.pdfAskCurrentPage)
        const chipBtn = container.querySelector<HTMLButtonElement>(`[data-knowledge-pdf-study-action="${testCase.action}"]`)
        assert(chipBtn)
        expect(chipBtn.textContent).toBe(testCase.label)

        await act(async () => { chipBtn.click() })

        expect(prefillDraft).toHaveBeenCalledTimes(index + 1)
        expect(prefillDraft).toHaveBeenLastCalledWith(sessionId, testCase.expectedDraft)
        expect(dialogOpen).toBe(false)
      }

      // Also verify onAskCurrentPage callback path (e.g. KnowledgeEntry popover wrapper)
      await act(async () => {
        root?.render(
          <KnowledgeCitations
            t={formatZh}
            sessionId={sessionId}
            renderOriginal={renderOriginal}
            prefillDraft={prefillDraft}
            onAskCurrentPage={onAskCurrentPage}
            citations={[{
              workspaceId: 'ws-alpha',
              path: 'notes/calculus-notes.pdf',
              sha256: 'd'.repeat(64),
              revisionId: 'rev-3',
              page: 2,
              format: 'pdf',
            }]}
          />,
        )
      })
      const openBtn = container.querySelector<HTMLButtonElement>('button')
      assert(openBtn)
      await act(async () => { openBtn.click() })
      const nextBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.pdfNextPage)
      assert(nextBtn)
      await act(async () => { nextBtn.click() })
      await vi.waitFor(() => {
        expect(renderOriginal).toHaveBeenLastCalledWith(expect.any(Uint8Array), 3, expect.any(HTMLCanvasElement), expect.any(AbortSignal))
      })
      const labBtn = container.querySelector<HTMLButtonElement>('[data-knowledge-pdf-study-action="lab"]')
      assert(labBtn)
      await act(async () => { labBtn.click() })
      expect(onAskCurrentPage).toHaveBeenCalledTimes(1)
      expect(onAskCurrentPage).toHaveBeenCalledWith('请基于《calculus-notes.pdf》第 3 页的核心概念，帮我做一个可交互实验台演示。')
      expect(prefillDraft).toHaveBeenCalledTimes(2)
      expect(dialogOpen).toBe(false)
      // Only PDF original fetches occurred; no submission request was triggered
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      if (showModalDescriptor !== undefined) {
        Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor)
      } else {
        Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
      }
      if (closeDescriptor !== undefined) {
        Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor)
      } else {
        Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
      }
      fetchMock.mockRestore()
    }
  })

  it('preserves innerCtx receiver when mountKnowledgeUi prefillDraft calls innerCtx.get()', async () => {
    const requestDraftInitialization = vi.fn(() => 'applied')
    const focus = vi.fn()
    const binding = { ctx: { scopeId: 'bound-scope' } }
    const using = vi.fn(async (
      _id: string,
      _options: { readonly source: string },
      fn: (ref: { readonly binding: typeof binding }) => Promise<void>,
    ) => fn({ binding }))
    const registeredInjects = new Map<string, () => unknown>()

    class StrictReceiverContext {
      readonly #services: ReadonlyMap<string, unknown>
      readonly remote = {
        $mount: vi.fn(async () => async () => {}),
        avenloKnowledge: {},
      }
      readonly fileUpload = {}
      readonly locale = {
        register: vi.fn(() => () => {}),
        bind: vi.fn(() => (key: string) => key),
      }
      readonly uiSession = {
        adapter: {
          current: {
            getSnapshot: () => ({ key: 'sess-strict' }),
            subscribe: () => () => {},
          },
        },
      }
      readonly configForms = {
        get: () => ({
          getSnapshot: () => ({}),
          subscribe: () => () => {},
          mutate: vi.fn(),
        }),
      }
      readonly slots = {
        inject: (_name: string, fn: () => unknown) => fn(),
        register: (options: { readonly id?: string; readonly inject?: () => unknown }) => {
          if (options.id !== undefined && options.inject !== undefined) {
            registeredInjects.set(options.id, options.inject)
          }
          return () => {}
        },
      }

      constructor(services: ReadonlyMap<string, unknown>) {
        this.#services = services
      }

      get(name: string): unknown {
        return this.#services.get(name)
      }

      effect(fn: () => unknown): () => void {
        fn()
        return () => {}
      }

      on(): () => void {
        return () => {}
      }

      inject(
        _deps: readonly string[],
        callback: (innerCtx: StrictReceiverContext) => void,
      ): Promise<void> & { dispose: () => Promise<void> } {
        callback(this)
        return Object.assign(Promise.resolve(), { dispose: async () => {} })
      }
    }

    const strictCtx = new StrictReceiverContext(new Map<string, unknown>([
      ['sessions', { using }],
      ['conversation', {
        input: {
          requestDraftInitialization,
          for: vi.fn(() => ({ focus })),
        },
      }],
    ]))

    const dispose = await knowledgeUi.mountKnowledgeUi(strictCtx as never, knowledgeRemote)
    try {
      const citationsInject = registeredInjects.get('avenlo-knowledge-citations')
      assert(citationsInject)
      const face = citationsInject() as { readonly prefillDraft: (sessionId: string, prompt: string) => Promise<void> }
      await face.prefillDraft('sess-strict', '请解释 linear-algebra.pdf 第 3 页')
      expect(using).toHaveBeenCalledWith('sess-strict', { source: 'avenloKnowledge' }, expect.any(Function))
      expect(requestDraftInitialization).toHaveBeenCalledWith(binding, {
        prompt: '请解释 linear-algebra.pdf 第 3 页',
        whenDraftExists: 'append',
      })
      expect(focus).toHaveBeenCalledTimes(1)
    } finally {
      await dispose()
    }
  })

  it('expands >5 search hits, guards Escape while PDF dialog is open, closes on backdrop click, and closes popover on ask-current-page', async () => {
    const sessionId = SessionId('sess-pdf-guard')
    const path = '/repo/pdf-guard'
    const workspaceId = 'ws-pdf-guard'
    const prefillDraft = vi.fn(async () => {})
    const renderOriginal = vi.fn(async () => ({ width: 400, height: 600, numPages: 3 }))
    const sha256 = 'a'.repeat(64)
    const revisionId = '22222222-2222-4222-8222-222222222222'
    const hits = Array.from({ length: 7 }, (_, idx) => ({
      path: idx === 0 ? '.avenlo/knowledge/book.pdf' : `doc-${idx}.md`,
      snippet: `命中片段 ${idx + 1}`,
      score: 10 - idx,
      format: idx === 0 ? ('pdf' as const) : ('text' as const),
      ...(idx === 0 ? { page: 2, sha256, revisionId } : {}),
    }))
    const searchIndex = vi.fn(async () => ({
      workspaceRoot: path,
      autoSynced: false,
      hits,
      totalHits: 7,
      avenloKnowledgeCitations: [{
        workspaceId,
        path: '.avenlo/knowledge/book.pdf',
        sha256,
        revisionId,
        page: 2,
        format: 'pdf' as const,
      }],
    }))
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 })))
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '')
    })
    const closeSpy = vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function close(this: HTMLDialogElement) {
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    })
    root = createRoot(container)
    try {
      await act(async () => {
        root?.render(
          <KnowledgeEntry
            sessionId={sessionId}
            useSession={sessionHook(sessionId)}
            useSessions={sessionCatalogHook(sessionId, path)}
            useWorkspaces={selector => selector(workspaces(sessionId, path, workspaceId))}
            t={formatZh}
            status={vi.fn(async () => statusFor(path, 7))}
            sync={vi.fn()}
            searchIndex={searchIndex}
            renderOriginal={renderOriginal}
            prefillDraft={prefillDraft}
          />,
        )
      })
      await act(async () => {
        window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
          detail: { sessionId, open: true, query: '线性代数' },
        }))
      })
      const popover = document.body.querySelector<HTMLDivElement>('[role="dialog"]')
      expect(popover).not.toBeNull()

      const searchInput = popover!.querySelector<HTMLInputElement>('input[type="search"]')!
      expect(searchInput).not.toBeNull()

      expect(popover!.querySelectorAll('ol li')).toHaveLength(5)
      const showAllBtn = Array.from(popover!.querySelectorAll('button')).find(btn => btn.textContent?.includes('7'))
      expect(showAllBtn).toBeDefined()
      await act(async () => { showAllBtn?.click() })
      expect(popover!.querySelectorAll('ol li')).toHaveLength(7)

      const pdfBtn = Array.from(popover!.querySelectorAll('button')).find(btn => btn.textContent?.includes('book.pdf'))
      expect(pdfBtn).toBeDefined()
      await act(async () => { pdfBtn?.click() })
      const pdfDialog = document.body.querySelector<HTMLDialogElement>('dialog[open]')
      expect(pdfDialog).not.toBeNull()

      // Escape while <dialog open> must NOT close the underlying KnowledgeEntry popover
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

      // Pointerdown inside dialog followed by click on backdrop must NOT close the <dialog>
      const dialogHeader = pdfDialog!.querySelector('header')
      assert(dialogHeader)
      await act(async () => {
        dialogHeader.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        pdfDialog!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(document.body.querySelector('dialog[open]')).not.toBeNull()

      // ArrowLeft/ArrowRight with modifier keys must NOT turn pages
      const renderCallsBeforeModifier = renderOriginal.mock.calls.length
      await act(async () => {
        pdfDialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))
        pdfDialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', metaKey: true, bubbles: true, cancelable: true }))
        pdfDialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      expect(renderOriginal).toHaveBeenCalledTimes(renderCallsBeforeModifier)
      expect(pdfDialog!.querySelector('canvas')?.getAttribute('data-knowledge-pdf-page')).toBe('2')

      // Backdrop pointerdown + click closes the <dialog>
      await act(async () => {
        pdfDialog!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        pdfDialog!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(document.body.querySelector('dialog[open]')).toBeNull()
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

      // Reopen PDF and click "ask about current page" -> closes popover and calls prefillDraft
      await act(async () => { pdfBtn?.click() })
      const askPageBtn = document.body.querySelector<HTMLButtonElement>('[data-knowledge-pdf-ask-page]')
      expect(askPageBtn).not.toBeNull()
      await act(async () => { askPageBtn?.click() })
      expect(prefillDraft).toHaveBeenCalledWith(sessionId, expect.stringContaining('book.pdf'))
      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      showModalSpy.mockRestore()
      closeSpy.mockRestore()
    }
  })

  it('unlocks KnowledgeFileActions after aborted request, clears search on Escape without closing popover, guards IME Enter, and shows alert when prefillDraft rejects', async () => {
    // 1. KnowledgeFileActions releases active.current lock even when an in-flight request rejects with AbortError
    let rejectFirstRemove: ((reason?: unknown) => void) | undefined
    let removeCalls = 0
    const removeWorkspaceOriginal = vi.fn(
      async (_wsId: string, _path: string, _sha: string, _rev: string, signal?: AbortSignal): Promise<void> => {
        removeCalls += 1
        expect(signal).toBeInstanceOf(AbortSignal)
        if (removeCalls === 1) {
          await new Promise<never>((_resolve, reject) => {
            rejectFirstRemove = reject
          })
        }
      },
    )
    const onSettled = vi.fn()
    root = createRoot(container)
    await act(async () => {
      root?.render(
        <KnowledgeFileActions
          workspaceId={'ws-abort-fix' as WorkspaceId}
          path=".avenlo/knowledge/spec.md"
          sha256={'a'.repeat(64)}
          revisionId="rev-1"
          uploadWorkspaceFile={vi.fn()}
          removeWorkspaceOriginal={removeWorkspaceOriginal}
          onSettled={onSettled}
          t={formatZh}
        />,
      )
    })

    const clickRemoveAndConfirm = async () => {
      const removeBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.fileRemove)!
      await act(async () => { removeBtn.click() })
      const confirmBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.fileRemoveConfirm)!
      await act(async () => { confirmBtn.click() })
    }

    const firstRemoveBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.fileRemove)!
    await act(async () => { firstRemoveBtn.click() })
    const firstConfirmBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent === zh.fileRemoveConfirm)!
    act(() => { firstConfirmBtn.click() })
    expect(removeWorkspaceOriginal).toHaveBeenCalledTimes(1)

    await act(async () => {
      rejectFirstRemove?.(new DOMException('Aborted', 'AbortError'))
      await Promise.resolve()
    })

    await clickRemoveAndConfirm()
    expect(removeWorkspaceOriginal).toHaveBeenCalledTimes(2)
    expect(onSettled).toHaveBeenCalledTimes(1)

    // 2. KnowledgeEntry search input guards IME Enter and clears non-empty query on Escape without closing popover
    const sessionId = SessionId('sess-kb-esc-ime')
    const path = '/repo/ime-docs'
    const searchIndex = vi.fn(async () => ({ workspaceRoot: path, autoSynced: false, totalHits: 0, hits: [] }))
    await act(async () => {
      root?.render(
        <KnowledgeEntry
          sessionId={sessionId}
          useSession={sessionHook(sessionId)}
          useSessions={sessionCatalogHook(sessionId, path)}
          useWorkspaces={selector => selector(workspaces(sessionId, path))}
          t={formatZh}
          status={vi.fn(async () => statusFor(path, 2))}
          sync={vi.fn()}
          searchIndex={searchIndex}
        />,
      )
    })
    await act(async () => {
      window.dispatchEvent(new CustomEvent('avenlo:open-knowledge-entry', {
        detail: { sessionId, open: true, query: '初查' },
      }))
    })
    const popover = document.body.querySelector<HTMLDivElement>('[role="dialog"]')!
    expect(popover).not.toBeNull()
    searchIndex.mockClear()
    const searchInput = popover.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      const tracker = (searchInput as HTMLInputElement & { _valueTracker?: { setValue(value: string): void } })._valueTracker
      searchInput.value = '红黑树'
      tracker?.setValue('')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(searchInput.value).toBe('红黑树')

    // IME Enter must NOT submit the form
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    })
    expect(searchIndex).not.toHaveBeenCalled()

    // First Escape clears query while keeping KnowledgeEntry popover open
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(searchInput.value).toBe('')
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    // 3. KnowledgeCitations shows role="alert" error banner and keeps dialog open when prefillDraft rejects
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 })))
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    })
    const closeSpy = vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    })
    try {
      const failingPrefill = vi.fn(async () => { throw new Error('draft channel busy') })
      await act(async () => {
        root?.render(
          <KnowledgeCitations
            t={formatZh}
            sessionId={sessionId}
            citations={[{
              workspaceId: 'ws-cite-err',
              path: 'handbook.pdf',
              format: 'pdf',
              page: 1,
              sha256: 'b'.repeat(64),
              revisionId: '33333333-3333-4333-8333-333333333333',
            }]}
            renderOriginal={vi.fn(async () => ({ width: 400, height: 600, numPages: 3 }))}
            prefillDraft={failingPrefill}
          />,
        )
      })
      const openPdfBtn = container.querySelector<HTMLButtonElement>('button')!
      await act(async () => { openPdfBtn.click() })
      const pdfDialog = container.querySelector<HTMLDialogElement>('dialog[open]')!
      expect(pdfDialog).not.toBeNull()
      const askPageBtn = pdfDialog.querySelector<HTMLButtonElement>('[data-knowledge-pdf-ask-page]')!
      await act(async () => { askPageBtn.click() })
      expect(failingPrefill).toHaveBeenCalledTimes(1)
      expect(pdfDialog.hasAttribute('open')).toBe(true)
      const prefillAlertText = pdfDialog.querySelector('[role="alert"]')?.textContent ?? ''
      expect(prefillAlertText).toContain(zh.errorUnexpected)
      expect(prefillAlertText).not.toContain('draft channel busy')
    } finally {
      vi.unstubAllGlobals()
      showModalSpy.mockRestore()
      closeSpy.mockRestore()
    }
  })
})
