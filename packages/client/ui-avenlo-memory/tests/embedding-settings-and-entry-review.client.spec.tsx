// @vitest-environment jsdom
import { act, cleanup as cleanupDom, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { createMemoryEmbeddingSettings, type MemoryProfileConfig } from '../src/client/embedding-settings.ts'
import { zh, type MemoryKey } from '../src/client/locales.ts'
import { MemoryEntry } from '../src/client/MemoryEntry.tsx'
import { MemorySettingsPage } from '../src/client/MemorySettingsPage.tsx'
import type { MemoryPageView } from '../src/client/types.ts'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const fn of disposers.splice(0).reverse()) fn()
  cleanupDom()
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

function createFakeConfigForm(
  initial: MemoryProfileConfig = {},
  base: MemoryProfileConfig = {},
): {
  readonly form: ConfigForm<MemoryProfileConfig>
  readonly mutations: Array<{ readonly ops: readonly SettingsPathOpView[] }>
} {
  let currentUser: MemoryProfileConfig = { ...initial }
  let revision = 1
  const listeners = new Set<() => void>()
  const mutations: Array<{ readonly ops: readonly SettingsPathOpView[] }> = []

  const snapshot = (): ConfigFormSnapshot<MemoryProfileConfig> => ({
    status: 'ready',
    writable: true,
    revision,
    value: { ...base, ...currentUser },
    base,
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
    mutate: async (ops) => {
      mutations.push({ ops })
      const next: Record<string, unknown> = { ...currentUser }
      for (const op of ops) {
        const topKey = op.path[0]
        if (topKey === undefined) continue
        if (op.op === 'unset' && op.path.length === 1) {
          Reflect.deleteProperty(next, topKey)
        } else if (op.op === 'set' && op.path.length === 1) {
          next[topKey] = op.value
        }
      }
      currentUser = next
      revision += 1
      for (const listener of listeners) listener()
      return true
    },
  }
  return { form, mutations }
}

describe('MemorySettingsPage remote embedding and MemoryEntry FSRS-6 / causal rollback', () => {
  it('supports remote OpenAI-compatible embedding mode and recallStrategy in MemorySettingsPage', async () => {
    const { form } = createFakeConfigForm()
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    const warmVectors = vi.fn(async () => ({ warmed: 3, skipped: false }))

    function Harness() {
      const useEmbeddingSettings = <R,>(selector: (state: ReturnType<typeof binding.store.getSnapshot>) => R): R =>
        useSyncExternalStore(listener => binding.store.subscribe(listener), () => selector(binding.store.getSnapshot()))
      return (
        <MemorySettingsPage
          t={t as never}
          embedding={binding.actions}
          useEmbeddingSettings={useEmbeddingSettings}
          warmVectors={warmVectors}
          useWorkspaces={selector => selector({
            phase: 'ready',
            items: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
            state: 'idle',
            error: null,
          })}
        />
      )
    }

    render(<Harness />)
    // Strictly 2 top-level modes: 纯本地 and API
    expect(screen.getByRole('tab', { name: zh.memoryModeLexicalChoice })).toBeTruthy()
    expect(screen.getByRole('tab', { name: zh.memoryModeApiChoice })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: zh.memoryModeApiChoice }))
    const providerButton = document.getElementById('avenlo-memory-api-provider') as HTMLButtonElement
    fireEvent.click(providerButton)
    fireEvent.click(screen.getByRole('menuitem', { name: zh.memoryModeRemoteChoice }))
    fireEvent.change(screen.getByLabelText(zh.memoryRemoteEndpoint), { target: { value: 'https://api.siliconflow.cn/v1' } })
    fireEvent.change(screen.getByLabelText(zh.memoryLocalModel), { target: { value: 'BAAI/bge-m3' } })
    // Invalid env var name is rejected until corrected
    fireEvent.change(screen.getByLabelText(zh.memoryRemoteApiKeyEnv), { target: { value: '123-BAD' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: zh.memorySettingsSave }).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(zh.memoryRemoteApiKeyEnv), { target: { value: 'SILICONFLOW_API_KEY' } })
    fireEvent.click(screen.getByRole('checkbox', { name: zh.memoryAuthorizeGlobal }))
    // Dynamic recall strategy description updates per selection
    expect(screen.getByText(zh.memoryRecallModelFirstDesc)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: zh.memoryRecallEmbeddingOnly }))
    expect(screen.getByText(zh.memoryRecallEmbeddingOnlyDesc)).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memorySettingsSave }))
    })
    expect(form.getSnapshot().value?.embeddingMode).toBe('remote')
    expect(form.getSnapshot().value?.recallStrategy).toBe('embedding-only')
    expect(form.getSnapshot().value?.remoteEmbedding).toEqual({
      endpoint: 'https://api.siliconflow.cn/v1',
      model: 'BAAI/bge-m3',
      apiKeyEnv: 'SILICONFLOW_API_KEY',
      authorizeGlobal: true,
      authorizeSession: false,
      workspaceIds: [],
    })
    expect(screen.getByText(zh.memoryStorageCatCoreTitle)).toBeTruthy()
    // Folds and external links stay out of end-user settings; the saved vector service exposes
    // the pre-0.4 on-demand index warmup entry with its inline status feedback.
    expect(document.querySelectorAll('details')).toHaveLength(0)
    expect(document.querySelectorAll('a')).toHaveLength(0)
    expect(screen.getByRole('button', { name: zh.memoryWarmVectorsAction })).toBeTruthy()
    expect(warmVectors).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memoryWarmVectorsAction }))
    })
    expect(warmVectors).toHaveBeenCalledTimes(1)
    expect(screen.getByText(t('memoryWarmVectorsDone', { count: 3 }))).toBeTruthy()
  })

  it('renders 3-domain filters, FSRS-6 review buttons, promoteToGlobal, concurrent conflict badges, card scan breaker, and causal rollback', async () => {
    const studyRecord: MemoryRecord = {
      id: 'rec-study-1' as MemoryId,
      factId: 'fact-study-1' as MemoryId,
      category: 'user_fact',
      domain: 'study',
      kind: 'mistake',
      mastery: 'weak',
      text: '定积分换元法容易忘记同步变换上下限',
      bodyRef: 'cards/study/general/mistake--general--rec-study-1.md',
      scope: { kind: 'workspace', workspaceId: 'ws-1' as WorkspaceId },
      source: { sessionId: 's-1' as SessionId, seqs: [1], detail: '学习记录', nature: 'reported' },
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: '2026-12-01T00:00:00.000Z',
      useCount: 1,
      status: 'active',
      approvedBy: 'direct',
    }

    const viewData: MemoryPageView = {
      embeddingMode: 'remote',
      remoteAuthorized: true,
      pending: [{
        id: 'draft-occ-1' as MemoryId,
        category: 'user_fact',
        text: '本项目统一使用 yarn 执行单测',
        scope: { kind: 'workspace', workspaceId: 'ws-1' as WorkspaceId },
        source: { sessionId: 's-2' as SessionId, seqs: [2], detail: '并发写入', nature: 'reported' },
        createdAt: '2026-12-05T00:00:00.000Z',
        draftReason: 'concurrent-conflict',
        conflictPeerIds: [studyRecord.id],
        trustTier: 'T3_UNTRUSTED',
      }],
      approved: [studyRecord],
      history: [],
      evolutions: [{
        id: 'evo-1',
        at: '2026-12-02T00:00:00.000Z',
        kind: 'replace',
        oldIds: ['old-1' as MemoryId],
        newIds: [studyRecord.id],
        summary: '错误合并演化',
        before: [],
        guards: [],
        undone: false,
        undoBlocked: true,
      }],
      recent: [],
      cautious: false,
      pendingTotal: 1,
      approvedTotal: 1,
      historyTotal: 0,
      evolutionTotal: 1,
      pendingPage: 0,
      approvedPage: 0,
      historyPage: 0,
      evolutionPage: 0,
      pendingPages: 1,
      approvedPages: 1,
      historyPages: 0,
      evolutionPages: 1,
    }

    const promoteToGlobal = vi.fn(async () => ({}))
    const recordStudyReview = vi.fn(async () => ({ promotedToMastered: true }))
    const rollbackCausalClosure = vi.fn(async () => ({}))
    const scanLocalCardEdits = vi.fn(async () => ({
      scannedFiles: 0,
      bulkDeleteTripped: true,
      deletedRatio: 1,
      diffs: [{
        id: studyRecord.id,
        cardPath: studyRecord.bodyRef!,
        kind: 'deleted' as const,
        oldText: studyRecord.text,
        blockedReason: '检测到超过 50% 卡片被批量删除，已触发防误删熔断',
      }],
    }))
    const observedAddresses: string[] = []

    render(
      <MemoryEntry
        t={t as never}
        view="owner"
        presentation="page"
        useResource={((address: string) => {
          observedAddresses.push(address)
          return { status: 'live', value: viewData }
        }) as never}
        review={vi.fn(async () => ({}))}
        remember={vi.fn(async () => ({}))}
        correct={vi.fn(async () => ({}))}
        forget={vi.fn(async () => ({}))}
        changeScope={vi.fn(async () => ({}))}
        undo={vi.fn(async () => ({}))}
        setCautious={vi.fn(async () => ({}))}
        promoteToGlobal={promoteToGlobal}
        recordStudyReview={recordStudyReview}
        rollbackCausalClosure={rollbackCausalClosure}
        scanLocalCardEdits={scanLocalCardEdits}
      />,
    )

    // Healthy remote mode omits always-on technical badge; conflict & untrusted badges remain visible
    expect(screen.queryByText(zh.memoryBadgeRemote)).toBeNull()
    expect(screen.getByText(zh.pendingReasonConcurrentConflict)).toBeTruthy()
    expect(screen.getByText(zh.trustUntrustedBadge)).toBeTruthy()

    // Click Study domain chip -> resource address encodes domain=study
    fireEvent.click(screen.getByRole('button', { name: zh.domainStudy }))
    expect(observedAddresses.some(addr => addr.includes('domain=study'))).toBe(true)

    // Click FSRS-6 rating 3 ("独立对") -> displays mastered promotion toast when promotedToMastered=true
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.studyRateGood }))
    })
    expect(recordStudyReview).toHaveBeenCalledWith(studyRecord.id, 3, expect.any(AbortSignal))
    expect(screen.getByText(zh.studyPromotedMastered)).toBeTruthy()

    // Promote to global requires explicit 2-step confirmation
    fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.promoteToGlobal }))
    expect(promoteToGlobal).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.confirmPromoteGlobal }))
    })
    expect(promoteToGlobal).toHaveBeenCalledWith(studyRecord.id, expect.any(AbortSignal))

    // Switch to History & Evolution tab -> verify dead local-card scan stub is removed & causalRollback works even when undoBlocked=true
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    expect((await screen.findByRole('tab', { name: `${zh.evolutionTab} 1` })).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('button', { name: '检查本地导出' })).toBeNull()
    expect(scanLocalCardEdits).not.toHaveBeenCalled()
    const causalBtn = screen.getByRole('button', { name: zh.causalRollbackAction })
    expect((causalBtn as HTMLButtonElement).disabled).toBe(false)
    // Causal rollback requires explicit 2-step confirmation
    fireEvent.click(causalBtn)
    expect(rollbackCausalClosure).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.confirmCausalRollback }))
    })
    expect(rollbackCausalClosure).toHaveBeenCalledWith(studyRecord.id, expect.any(AbortSignal))
  })

  it('keeps cleared inputs empty without snapping back to base and blocks half-empty local/remote saves instead of silently dropping edits', async () => {
    const baseConfig: MemoryProfileConfig = {
      embeddingMode: 'lexical',
      localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'base-local-model', dimensions: 512 },
      remoteEmbedding: {
        endpoint: 'https://base.example.com/v1',
        model: 'base-remote-model',
        apiKeyEnv: 'BASE_REMOTE_KEY',
        dimensions: 1024,
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    }
    const userConfig: MemoryProfileConfig = {
      embeddingMode: 'lexical',
      localEmbedding: { endpoint: 'http://127.0.0.1:8080/v1', model: 'user-local-model', dimensions: 768 },
      remoteEmbedding: {
        endpoint: 'https://user.example.com/v1',
        model: 'user-remote-model',
        apiKeyEnv: 'USER_REMOTE_KEY',
        dimensions: 1536,
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    }
    const { form, mutations } = createFakeConfigForm(userConfig, baseConfig)
    const binding = createMemoryEmbeddingSettings(form)
    disposers.push(() => { binding.dispose() })

    // 1. Explicitly clearing endpoint must stay '' (never snap back to base 'http://127.0.0.1:11434/v1')
    binding.actions.edit('endpoint', '')
    expect(binding.store.getSnapshot().endpoint.text).toBe('')
    // Half-empty localEmbedding (endpoint cleared while model/dimensions remain) must surface invalid and block save
    expect(binding.store.getSnapshot().invalid).toBe(true)
    binding.actions.save()
    await Promise.resolve()
    expect(mutations).toHaveLength(0)
    expect(binding.store.getSnapshot().endpoint.text).toBe('')

    // 2. Clearing all localEmbedding fields makes it cleanly unsettable on save
    binding.actions.edit('model', '')
    binding.actions.edit('dimensions', '')
    expect(binding.store.getSnapshot().model.text).toBe('')
    expect(binding.store.getSnapshot().dimensions.text).toBe('')
    expect(binding.store.getSnapshot().invalid).toBe(false)
    binding.actions.save()
    await vi.waitFor(() => { expect(mutations).toHaveLength(1) })
    expect(mutations[0]?.ops).toContainEqual({ op: 'unset', path: ['localEmbedding'] })

    // 3. Clearing remoteApiKeyEnv keeps input empty (no snap-back to BASE_REMOTE_KEY) and saves cleanly while endpoint+model stay filled
    binding.actions.edit('remoteApiKeyEnv', '')
    expect(binding.store.getSnapshot().remoteApiKeyEnv.text).toBe('')
    expect(binding.store.getSnapshot().invalid).toBe(false)
    binding.actions.save()
    await vi.waitFor(() => { expect(mutations).toHaveLength(2) })
    expect(form.getSnapshot().user).toMatchObject({
      remoteEmbedding: {
        endpoint: 'https://user.example.com/v1',
        model: 'user-remote-model',
        dimensions: 1536,
        authorizeGlobal: true,
        authorizeSession: false,
        workspaceIds: [],
      },
    })
    expect((form.getSnapshot().user as MemoryProfileConfig).remoteEmbedding?.apiKeyEnv).toBeUndefined()

    // 4. Clearing only remoteEndpoint (leaving remoteModel + consent) stays empty and blocks save instead of silently dropping
    binding.actions.edit('remoteEndpoint', '')
    expect(binding.store.getSnapshot().remoteEndpoint.text).toBe('')
    expect(binding.store.getSnapshot().invalid).toBe(true)
    binding.actions.save()
    await Promise.resolve()
    expect(mutations).toHaveLength(2)
    expect(binding.store.getSnapshot().remoteEndpoint.text).toBe('')
  })
})
