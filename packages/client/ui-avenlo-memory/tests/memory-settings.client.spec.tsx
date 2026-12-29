// @vitest-environment jsdom
import { act, cleanup as cleanupDom, fireEvent, render, screen, within } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { MemoryId } from '@deepseek-ai/dsh-avenlo-memory/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSyncExternalStore } from 'react'
import { createMemoryEmbeddingSettings, type MemoryProfileConfig } from '../src/client/embedding-settings.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { MemorySettingsPage } from '../src/client/MemorySettingsPage.tsx'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import type { MemoryPageView } from '../src/client/types.ts'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const fn of disposers.splice(0).reverse()) fn()
  cleanupDom()
  window.sessionStorage.clear()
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

function createFakeConfigForm(initial: MemoryProfileConfig = {}): {
  readonly form: ConfigForm<MemoryProfileConfig>
  readonly mutations: Array<{ readonly ops: readonly SettingsPathOpView[]; readonly revision: number }>
} {
  let currentUser: MemoryProfileConfig = { ...initial }
  let revision = 1
  const listeners = new Set<() => void>()
  const mutations: Array<{ readonly ops: readonly SettingsPathOpView[]; readonly revision: number }> = []

  const snapshot = (): ConfigFormSnapshot<MemoryProfileConfig> => ({
    status: 'ready',
    writable: true,
    revision,
    value: currentUser,
    base: {},
    user: currentUser,
  })

  const form: ConfigForm<MemoryProfileConfig> = {
    getSnapshot: snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: vi.fn(),
    unset: vi.fn(),
    mutate: async (ops, rev) => {
      mutations.push({ ops, revision: rev ?? revision })
      const next: Record<string, unknown> = { ...currentUser }
      for (const op of ops) {
        const topKey = op.path[0]
        if (topKey === undefined) continue
        if (op.op === 'unset' && op.path.length === 1) {
          const entries = Object.entries(next).filter(([k]) => k !== topKey)
          currentUser = Object.fromEntries(entries)
          continue
        }
        if (op.op === 'set' && op.path.length === 1) {
          next[topKey] = op.value
        }
      }
      if (ops.some(op => op.op === 'set')) {
        currentUser = next
      }
      revision += 1
      for (const listener of listeners) listener()
      return true
    },
  }
  return { form, mutations }
}

function renderSettingsWithWorkspaces(
  binding: ReturnType<typeof createMemoryEmbeddingSettings>,
  workspaces: readonly WorkspaceView[],
  readStorageDir?: (signal?: AbortSignal) => Promise<string | undefined>,
  retryConfig?: () => void | Promise<void>,
): void {
  function Harness() {
    const useEmbeddingSettings = <R,>(selector: (state: ReturnType<typeof binding.store.getSnapshot>) => R): R =>
      useSyncExternalStore(listener => binding.store.subscribe(listener), () => selector(binding.store.getSnapshot()))
    return (
      <MemorySettingsPage
        t={t as never}
        embedding={binding.actions}
        useEmbeddingSettings={useEmbeddingSettings}
        {...(retryConfig === undefined ? {} : { retryConfig })}
        {...(readStorageDir === undefined ? {} : { readStorageDir })}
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

  render(<Harness />)
}

describe('MemorySettingsPage, mount settings.section, and MemoryEntry recall status badge', () => {
  it('maintains 1-to-1 bilingual dictionary keys across zh and en', () => {
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of zhKeys) {
      expect(zh[key as MemoryKey].trim().length).toBeGreaterThan(0)
      expect(en[key as MemoryKey].trim().length).toBeGreaterThan(0)
    }
  })

  it('registers settings.section (id: avenlo-memory, order: 52) when configForms is present and disposes cleanly', async () => {
    const ctx = new Context()
    try {
      ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
      class MockRemote extends Service {
        constructor() { super(ctx, 'remote') }
        async $mount(_contribution: TypertRemoteContribution) { return async () => {} }
      }
      new MockRemote()
      ctx.provide('remote:avenloMemory', {
        review: vi.fn(),
        overview: vi.fn(),
        ownerOverview: vi.fn(),
        prepareOwner: vi.fn(),
        commitOwner: vi.fn(),
        cancelOwner: vi.fn(),
        requestReview: vi.fn(),
      })
      ctx.provide('locale', new LocaleRuntime(ctx))
      class MockResources extends Service {
        constructor() { super(ctx, 'resources') }
        register = vi.fn(() => () => {})
      }
      new MockResources()
      const { form } = createFakeConfigForm()
      ctx.provide('configForms', { get: vi.fn(() => form) } as never)
      await ctx.plugin(SlotRegistry)
      ctx.slots.register({
        name: 'root',
        children: {
          'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' },
          'settings.section': { kind: 'list', scope: 'root' },
        },
      } as never, () => null)

      const contributions: TypertRemoteContribution[] = [
        { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
      ]
      const fiber = await ctx.plugin({ inject: [...inject], apply: c => mountMemoryUi(c, contributions) }).await()
      const section = ctx.slots.entriesOfSlot('settings.section').find(e => e.options.id === 'avenlo-memory')
      expect(section).toBeDefined()
      expect(section?.options.order).toBe(52)
      expect(typeof section?.component).toBe('function')
      expect(typeof section?.component === 'function' ? section.component.name : '').toBe('LazyMemorySettingsPage')

      await fiber.dispose()
      expect(ctx.slots.entriesOfSlot('settings.section').some(e => e.options.id === 'avenlo-memory')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('validates loopback endpoints, displays Bailian query privacy notice, and saves 3-scope consents', async () => {
    const { form, mutations } = createFakeConfigForm()
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    const workspaces: WorkspaceView[] = [
      {
        workspaceId: 'ws-one' as WorkspaceView['workspaceId'],
        defaultEnvironmentId: 'env-one' as WorkspaceView['defaultEnvironmentId'],
        title: 'Avenlo Core',
        path: '/projects/avenlo',
        sessionIds: [],
        createdAt: '2026-11-22',
        updatedAt: '2026-11-22',
      },
    ]

    renderSettingsWithWorkspaces(binding, workspaces)
    expect(screen.getByRole('status').textContent).toContain(zh.memoryStatusLexical)

    // Helper to switch to API mode and pick a specific API provider from the dropdown
    const selectApiProvider = (providerLabel: string): void => {
      fireEvent.click(screen.getByRole('tab', { name: zh.memoryModeApiChoice }))
      const providerButton = document.getElementById('avenlo-memory-api-provider') as HTMLButtonElement
      fireEvent.click(providerButton)
      fireEvent.click(screen.getByRole('menuitem', { name: providerLabel }))
    }

    // Switch to local API provider: non-loopback rejected, loopback accepted
    selectApiProvider(zh.memoryModeLocalChoice)
    expect(screen.getByText(zh.memoryPendingChanges).closest('[role="status"]')).not.toBeNull()
    expect(screen.queryByText(zh.memoryAuthorizationGroup)).toBeNull()
    expect(screen.getByText(zh.memoryRecallModelFirstOfflineDesc)).toBeTruthy()
    expect(screen.queryByText(/云端/)).toBeNull()
    const endpointInput = screen.getByLabelText(zh.memoryLocalEndpoint)
    const modelInput = screen.getByLabelText(zh.memoryLocalModel)

    fireEvent.change(endpointInput, { target: { value: 'https://api.openai.com/v1' } })
    fireEvent.change(modelInput, { target: { value: 'bge-m3' } })
    expect(binding.store.getSnapshot().invalid).toBe(true)

    fireEvent.change(endpointInput, { target: { value: 'http://127.0.0.1:11434/v1' } })
    expect(binding.store.getSnapshot().invalid).toBe(false)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(mutations).toHaveLength(1)
    expect(form.getSnapshot().value).toEqual({
      embeddingMode: 'local',
      localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3' },
    })
    expect(screen.getAllByRole('status')[0]?.textContent).toContain(zh.memoryStatusLocal)

    // Switch to Bailian provider under API mode: verify explicit query privacy notice and 3-scope checkboxes
    selectApiProvider(zh.memoryModeBailianChoice)
    expect(screen.getByText(zh.memoryRecallModelFirstDesc)).toBeTruthy()
    const privacyText = screen.getByText(zh.memoryBailianPrivacyNotice).textContent ?? ''
    expect(privacyText).toContain('查找词')
    expect(privacyText).toContain('未勾选的范围不会发出去')
    expect(privacyText).toContain('单独控制')

    fireEvent.click(screen.getByRole('checkbox', { name: zh.memoryAuthorizeGlobal }))
    fireEvent.click(screen.getByRole('checkbox', { name: /允许工作区「Avenlo Core」/u }))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.embeddingMode).toBe('bailian')
    expect(form.getSnapshot().value?.bailianEmbedding).toEqual({
      region: 'beijing',
      model: 'text-embedding-v4',
      authorizeGlobal: true,
      authorizeSession: false,
      workspaceIds: ['ws-one'],
    })
    expect(screen.getAllByRole('status')[0]?.textContent).toContain(zh.memoryStatusBailianActive)

    // Switching away from local resets hidden invalid drafts so Save succeeds cleanly
    // without erasing saved localEmbedding.
    selectApiProvider(zh.memoryModeLocalChoice)
    fireEvent.change(screen.getByLabelText(zh.memoryLocalEndpoint), { target: { value: 'https://blocked.example.com/v1' } })
    expect(binding.store.getSnapshot().invalid).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: zh.memoryModeLexicalChoice }))
    expect(binding.store.getSnapshot().invalid).toBe(false)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.embeddingMode).toBe('lexical')
    expect(form.getSnapshot().value?.localEmbedding).toEqual({
      endpoint: 'http://127.0.0.1:11434/v1',
      model: 'bge-m3',
    })
  })

  it('displays live retrieval mode status badge in MemoryEntry header across popover and page modes', () => {
    const baseOverview: MemoryPageView = {
      embeddingMode: 'lexical',
      recallMode: 'keyword',
      pending: [],
      approved: [],
      pendingTotal: 0,
      approvedTotal: 0,
      historyTotal: 0,
      evolutionTotal: 0,
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      pendingPages: 1,
      approvedPages: 1,
      historyPages: 1,
      evolutionPages: 1,
      history: [],
      evolutions: [],
      recent: [],
      cautious: false,
    }
    let currentData = baseOverview
    const props: MemoryEntryProps = {
      t: t as never,
      sessionId: 'sess-badge' as SessionId,
      useResource: (() => ({ status: 'live' as const, value: currentData, failure: undefined })) as MemoryEntryProps['useResource'],
      review: async (_ids: MemoryId[]) => ({}),
      remember: async () => ({}),
      correct: async () => ({}),
      forget: async () => ({}),
      changeScope: async () => ({}),
      undo: async () => ({}),
      setCautious: async () => ({}),
    }

    const view = render(<MemoryEntry {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    // Normal lexical mode omits always-on technical badge
    expect(screen.queryByText(zh.memoryBadgeLexical)).toBeNull()

    // Degraded / unauthorized warning mode surfaces the status badge
    currentData = { ...baseOverview, embeddingMode: 'bailian', recallMode: 'hybrid-configured', bailianAuthorized: false }
    view.rerender(<MemoryEntry {...props} />)
    expect(screen.getByText(zh.memoryBadgeBailianNoScope)).toBeTruthy()

    // Healthy authorized mode hides the badge again
    currentData = { ...baseOverview, embeddingMode: 'bailian', recallMode: 'hybrid-configured', bailianAuthorized: true }
    view.rerender(<MemoryEntry {...props} />)
    expect(screen.queryByText(zh.memoryBadgeBailian)).toBeNull()
    view.unmount()

    const populated: MemoryPageView = {
      ...baseOverview,
      approvedTotal: 1,
      approved: [{
        id: 'mem-1' as MemoryId,
        text: '测试记忆',
        category: 'user_fact',
        domain: 'daily',
        scope: { kind: 'global' },
        source: 'manual',
        confidence: 1,
        createdAt: 1,
        updatedAt: 1,
        evidence: [],
      } as never],
    }
    const emptyPage = render(<MemoryEntry {...props} presentation="page" useResource={(() => ({ status: 'live' as const, value: baseOverview, failure: undefined })) as MemoryEntryProps['useResource']} />)
    expect(screen.queryByText(zh.memoryEmbeddingModeLabel)).toBeNull()
    expect(screen.queryByText(zh.memoryBadgeLexical)).toBeNull()
    emptyPage.rerender(<MemoryEntry {...props} presentation="page" useResource={(() => ({ status: 'live' as const, value: { ...baseOverview, embeddingMode: 'bailian', recallMode: 'hybrid-configured', bailianAuthorized: false }, failure: undefined })) as MemoryEntryProps['useResource']} />)
    expect(screen.getByText(zh.memoryBadgeBailianNoScope)).toBeTruthy()
    emptyPage.unmount()

    render(<MemoryEntry {...props} presentation="page" useResource={(() => ({ status: 'live' as const, value: populated, failure: undefined })) as MemoryEntryProps['useResource']} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    // Healthy lexical mode omits always-on technical badge from the search row
    expect(document.querySelector('[data-memory-recall-badge]')).toBeNull()
    expect(screen.queryByText(zh.memoryBadgeLexical)).toBeNull()
  })

  it('removes redundant headings/hints and keeps multi-workspace authorization checkboxes usable inside a scrollable list', async () => {
    const { form } = createFakeConfigForm()
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    const workspaces: WorkspaceView[] = Array.from({ length: 10 }, (_, index) => ({
      workspaceId: `ws-${index + 1}` as WorkspaceView['workspaceId'],
      defaultEnvironmentId: `env-${index + 1}` as WorkspaceView['defaultEnvironmentId'],
      title: `Workspace ${index + 1}`,
      path: `/projects/ws-${index + 1}`,
      sessionIds: [],
      createdAt: '2026-11-22',
      updatedAt: '2026-11-22',
    }))

    renderSettingsWithWorkspaces(binding, workspaces)
    expect(screen.queryByText('决定回忆如何匹配对话；默认仅本地计算，不消耗外部接口。')).toBeNull()
    expect(screen.getAllByRole('heading', { name: zh.memoryEmbeddingModeLabel, level: 3 })).toHaveLength(1)
    expect(screen.queryByText('所有对话共用的个人偏好与长期事实')).toBeNull()
    expect(screen.queryByText('仅在单个对话内保留的私密内容')).toBeNull()
    expect(screen.queryByText(/自动复用「模型」/)).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: zh.memoryModeApiChoice }))
    const checkboxes = workspaces.map(ws =>
      screen.getByRole('checkbox', { name: new RegExp(`允许工作区「${ws.title}」`, 'u') }),
    )
    expect(checkboxes).toHaveLength(10)
    fireEvent.click(checkboxes[0]!)
    fireEvent.click(checkboxes[9]!)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.bailianEmbedding?.workspaceIds).toEqual(['ws-1', 'ws-10'])
  })

  it('excludes deleted workspaces from savedBailianAuthorized status and preserves rapid synchronous multi-workspace toggles', async () => {
    const { form } = createFakeConfigForm({
      embeddingMode: 'bailian',
      bailianEmbedding: {
        region: 'beijing',
        model: 'text-embedding-v4',
        authorizeGlobal: false,
        authorizeSession: false,
        workspaceIds: ['ws-deleted'],
      },
    })
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    const workspaces: WorkspaceView[] = [
      {
        workspaceId: 'ws-live-1' as WorkspaceView['workspaceId'],
        defaultEnvironmentId: 'env-live-1' as WorkspaceView['defaultEnvironmentId'],
        title: 'Live One',
        path: '/projects/live-1',
        sessionIds: [],
        createdAt: '2026-11-22',
        updatedAt: '2026-11-22',
      },
      {
        workspaceId: 'ws-live-2' as WorkspaceView['workspaceId'],
        defaultEnvironmentId: 'env-live-2' as WorkspaceView['defaultEnvironmentId'],
        title: 'Live Two',
        path: '/projects/live-2',
        sessionIds: [],
        createdAt: '2026-11-22',
        updatedAt: '2026-11-22',
      },
    ]

    renderSettingsWithWorkspaces(binding, workspaces)
    expect(screen.getByRole('status').textContent).toContain(zh.memoryStatusBailianNoScope)
    expect(screen.getByRole('status').textContent).not.toContain(zh.memoryStatusBailianActive)

    const cb1 = screen.getByRole('checkbox', { name: /允许工作区「Live One」/u })
    const cb2 = screen.getByRole('checkbox', { name: /允许工作区「Live Two」/u })
    // Rapid consecutive synchronous clicks keep both workspaces in the draft
    fireEvent.click(cb1)
    fireEvent.click(cb2)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.bailianEmbedding?.workspaceIds).toEqual(['ws-deleted', 'ws-live-1', 'ws-live-2'])
    expect(screen.getAllByRole('status')[0]?.textContent).toContain(zh.memoryStatusBailianActive)
  })

  it('keeps local search concise and explains model-assisted matching separately from cloud scopes', async () => {
    const { form } = createFakeConfigForm()
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    await act(async () => {
      renderSettingsWithWorkspaces(binding, [], async () => 'C:\\Users\\demo\\.dsh\\avenlo\\memory')
    })

    expect(screen.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent)).toEqual([
      zh.memoryEmbeddingModeLabel, zh.memoryRecallStrategyLabel, zh.memoryStorageGroup,
    ])
    expect(screen.queryByText(zh.memoryAuthorizationGroup)).toBeNull()
    expect(screen.getByText(zh.memoryRecallModelFirstOfflineDesc)).toBeTruthy()
    expect(screen.queryByText(/云端/)).toBeNull()
    expect(screen.queryByText(/完全离线/)).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    const storagePathNode = screen.getByTitle('C:\\Users\\demo\\.dsh\\avenlo\\memory')
    expect(storagePathNode).toBeTruthy()
    const save = screen.getByRole('button', { name: zh.memorySettingsSave })
    expect(screen.getByText(zh.memoryStorageFilesHeading).compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText(zh.memoryStorageCatCoreTitle)).toBeTruthy()
    expect(screen.getByText(zh.memoryStorageCatCacheTitle)).toBeTruthy()
    expect(screen.getByText(zh.memoryStorageCatCompanionTitle)).toBeTruthy()
    expect(screen.queryByText('memory-ops.jsonl')).toBeNull()
    expect(document.querySelectorAll('details')).toHaveLength(0)
    expect(document.querySelectorAll('a')).toHaveLength(0)
    fireEvent.click(screen.getByRole('tab', { name: zh.memoryRecallLexicalOnly }))
    expect(screen.getByText(zh.memoryRecallLexicalOnlyDesc)).toBeTruthy()
    expect(screen.queryByText(zh.memoryRecallModelFirstOfflineDesc)).toBeNull()
  })

  it('renders loading, pending-timeout with retry, unavailable, and storage error/timeout states without blanking', async () => {
    vi.useFakeTimers()
    try {
      const storageDirFn = vi.fn<(signal?: AbortSignal) => Promise<string | undefined>>()
        .mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'))
        .mockImplementationOnce(() => new Promise<string | undefined>(() => {}))
        .mockResolvedValueOnce('C:\\Users\\demo\\.dsh\\avenlo\\memory')

      let currentStatus: ConfigFormSnapshot<MemoryProfileConfig>['status'] = 'loading'
      const listeners = new Set<() => void>()
      const statusForm: ConfigForm<MemoryProfileConfig> = {
        getSnapshot: () => ({
          status: currentStatus,
          writable: true,
          revision: 1,
          value: currentStatus === 'ready' ? {} : undefined,
          base: {},
          user: {},
        }),
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set: vi.fn(),
        unset: vi.fn(),
        mutate: vi.fn(async () => true),
      }
      const binding = createMemoryEmbeddingSettings(statusForm)
      disposers.push(() => { binding.dispose() })

      const retryConfig = vi.fn()
      await act(async () => {
        renderSettingsWithWorkspaces(binding, [], storageDirFn, retryConfig)
      })
      expect(screen.getByText(zh.memorySettingsLoading)).toBeTruthy()
      expect(screen.getByText(zh.memoryStorageReadAborted)).toBeTruthy()

      // Retry storage directory into a pending promise -> timeout hint appears after 10s
      const storageRetry = screen.getAllByRole('button', { name: zh.memorySettingsRetry })[0]!
      fireEvent.click(storageRetry)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(screen.getByText(zh.memorySettingsPendingTimeout)).toBeTruthy()
      expect(screen.getByText(zh.memoryStoragePendingTimeout)).toBeTruthy()

      // Clicking the form timeout Retry button invokes real config refetch (retryConfig)
      const formTimeoutCard = screen.getByText(zh.memorySettingsPendingTimeout).closest('section')!
      fireEvent.click(within(formTimeoutCard).getByRole('button', { name: zh.memorySettingsRetry }))
      expect(retryConfig).toHaveBeenCalledTimes(1)

      // Unavailable state renders explicit unavailable message and storage card
      await act(async () => {
        currentStatus = 'unavailable'
        for (const listener of listeners) listener()
      })
      expect(screen.getByText(zh.memorySettingsUnavailable)).toBeTruthy()
      expect(screen.getByText(zh.memoryStorageGroup)).toBeTruthy()

      // Transitioning to ready recovers full settings controls
      await act(async () => {
        currentStatus = 'ready'
        for (const listener of listeners) listener()
      })
      expect(screen.getByRole('heading', { name: zh.memoryEmbeddingModeLabel })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores optional vector dimensions fields for local and remote embedding and validates 1-8192', async () => {
    const { form } = createFakeConfigForm()
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    renderSettingsWithWorkspaces(binding, [])
    fireEvent.click(screen.getByRole('tab', { name: zh.memoryModeApiChoice }))
    const localProvider = document.getElementById('avenlo-memory-api-provider') as HTMLButtonElement
    fireEvent.click(localProvider)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryModeLocalChoice }))
    fireEvent.change(screen.getByLabelText(zh.memoryLocalEndpoint), { target: { value: 'http://127.0.0.1:11434/v1' } })
    fireEvent.change(screen.getByLabelText(zh.memoryLocalModel), { target: { value: 'bge-m3' } })

    const localDimensions = screen.getByLabelText(zh.memoryLocalDimensions)
    fireEvent.change(localDimensions, { target: { value: '0' } })
    expect(binding.store.getSnapshot().invalid).toBe(true)
    expect(screen.getByRole('button', { name: zh.memorySettingsSave }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(localDimensions, { target: { value: '1024' } })
    expect(binding.store.getSnapshot().invalid).toBe(false)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value).toEqual({
      embeddingMode: 'local',
      localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dimensions: 1024 },
    })

    // Remote OpenAI-compatible embedding exposes its own optional dimensions field.
    const remoteProvider = document.getElementById('avenlo-memory-api-provider') as HTMLButtonElement
    fireEvent.click(remoteProvider)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryModeRemoteChoice }))
    fireEvent.change(screen.getByLabelText(zh.memoryRemoteEndpoint), { target: { value: 'https://api.example.com/v1' } })
    fireEvent.change(screen.getByLabelText(zh.memoryLocalModel), { target: { value: 'text-embedding-3-small' } })
    fireEvent.change(screen.getByLabelText(zh.memoryRemoteApiKeyEnv), { target: { value: 'OPENAI_API_KEY' } })
    fireEvent.click(screen.getByRole('checkbox', { name: zh.memoryAuthorizeGlobal }))
    fireEvent.change(screen.getByLabelText(zh.memoryLocalDimensions), { target: { value: '1536' } })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.remoteEmbedding?.dimensions).toBe(1536)
  })
})
