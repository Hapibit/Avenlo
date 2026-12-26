// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  CausalRippleAlert, MemoryContradictionPair, MemoryHealthReport, MemoryId, MemoryOverview, MemoryRecord,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { NS, zh } from '../src/client/locales.ts'
import type { MemoryPageView } from '../src/client/types.ts'
import { bindMemoryV4EntryActions, createGraphRecordsLoader } from '../src/client/v4-actions.ts'

const zhMap: Readonly<Record<string, string>> = zh
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = zhMap[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function sampleRecord(id: string, text: string): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: `fact-${id}` as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: 'sess-ui' as SessionId, seqs: [1], detail: '原话', nature: 'reported' },
    createdAt: '2026-10-01T08:00:00.000Z',
    lastUsedAt: '2026-10-05T08:00:00.000Z',
    useCount: 1,
    status: 'active',
    approvedBy: 'owner',
  }
}

function makeOverview(records: readonly MemoryRecord[], total: number, pageIndex: number, pages: number): MemoryOverview {
  return {
    pending: [],
    approved: [...records],
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
    pendingTotal: 0,
    approvedTotal: total,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: pageIndex,
    historyPage: 0,
    evolutionPage: 0,
    pendingPages: 1,
    approvedPages: pages,
    historyPages: 1,
    evolutionPages: 1,
  }
}

describe('Memory 4.0 UI adversarial review fixes (P1-7 & P1-8)', () => {
  it('[P1-7] fetches full paginated snapshot (> 20 records) when projecting memory graph', async () => {
    const all45 = Array.from({ length: 45 }, (_, idx) => sampleRecord(`graph-${idx + 1}`, `图谱活跃记忆 #${idx + 1}`))
    const page0Records = all45.slice(0, 20)
    const ownerOverview = vi.fn(async (_filter: string, _p: number, approvedPage: number) => ({
      ok: true as const,
      value: makeOverview(all45.slice(approvedPage * 20, approvedPage * 20 + 20), 45, approvedPage, 3),
    }))
    const overview: Context['remote']['avenloMemory']['overview'] = vi.fn(async () => ({
      ok: true as const,
      value: makeOverview([], 0, 0, 1),
    }))
    const loader = createGraphRecordsLoader({ ownerOverview, overview })

    const dispatched: Array<{ readonly records?: readonly MemoryRecord[] }> = []
    const onProject = (ev: Event) => {
      const detail = (ev as CustomEvent<{ records?: readonly MemoryRecord[] }>).detail
      dispatched.push({ ...(detail?.records ? { records: detail.records } : {}) })
    }
    window.addEventListener('avenlo:project-memory-graph', onProject)

    try {
      const pageView: MemoryPageView = { ...makeOverview(page0Records, 45, 0, 3) }
      const props: MemoryEntryProps = {
        t,
        view: 'owner',
        useResource: ((address: string) => ({ status: address ? 'live' : 'none', value: address ? pageView : undefined })) as MemoryEntryProps['useResource'],
        review: vi.fn(async () => ({})),
        remember: vi.fn(async () => ({})),
        correct: vi.fn(async () => ({})),
        forget: vi.fn(async () => ({})),
        changeScope: vi.fn(async () => ({})),
        undo: vi.fn(async () => ({})),
        setCautious: vi.fn(async () => ({})),
        loadGraphRecords: loader,
      }
      render(<MemoryEntry {...props} />)
      fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
      fireEvent.click(screen.getByRole('button', { name: zh.viewMemoryGraphBtn }))

      await waitFor(() => {
        expect(dispatched).toHaveLength(1)
      })
      expect(ownerOverview).toHaveBeenCalledTimes(3)
      expect(dispatched[0]?.records).toHaveLength(45)
    } finally {
      window.removeEventListener('avenlo:project-memory-graph', onProject)
    }
  })

  it('[P1-8] renders contradiction arbitration card only once in page mode when MemoryHealthPanel is present', async () => {
    const rec = sampleRecord('dup-c1', '喜欢喝手冲黑咖啡')
    const contradiction: MemoryContradictionPair = {
      key: 'pair-dedup',
      olderId: 'c-old' as MemoryId,
      newerId: 'c-new' as MemoryId,
      olderText: '旧偏好：喜欢美式',
      newerText: '新偏好：彻底戒掉咖啡',
      reason: 'polarity-conflict',
      signal: '咖啡偏好冲突',
    }
    const rippleAlert: CausalRippleAlert = {
      id: 'ripple-1',
      createdAt: '2026-10-05T00:00:00Z',
      triggerRecordId: 'c-new' as MemoryId,
      triggerText: '触发波纹：搬去上海定居',
      proposals: [{
        targetRecordId: 'c-target' as MemoryId,
        targetText: '每周订购咖啡豆',
        causedByRecordId: 'c-new' as MemoryId,
        newFactText: '触发波纹：搬去上海定居',
        classification: 'contradicted_consequence',
        suggestedAction: 'invalidate',
        reason: '居住地迁移导致本地自取失效',
        hopDistance: 1,
        sharedEntities: ['上海'],
      }],
    }
    const healthReport: MemoryHealthReport = {
      generatedAt: '2026-10-05T00:00:00Z',
      score: 76,
      grade: 'attention',
      summary: {
        activeCount: 3,
        coreCoveredCount: 3,
        indexedOverflowCount: 0,
        topicBucketCount: 1,
        duplicateClusterCount: 0,
        contradictionCount: 1,
        attentionCount: 0,
        rotCandidateCount: 0,
      },
      duplicates: [],
      contradictions: [contradiction],
      needsAttention: [],
      rotCandidates: [],
      topicBuckets: [],
      rippleAlerts: [rippleAlert],
    }

    const pageView: MemoryPageView = { ...makeOverview([rec], 1, 0, 1) }
    const props: MemoryEntryProps = {
      t,
      view: 'owner',
      presentation: 'page',
      useResource: ((address: string) => ({ status: address ? 'live' : 'none', value: address ? pageView : undefined })) as MemoryEntryProps['useResource'],
      inspectHealth: vi.fn(async () => healthReport),
      resolveConflictPair: vi.fn(async () => ({ action: 'keep_newer' as const, keptIds: [contradiction.newerId], retiredIds: [contradiction.olderId] })),
      review: vi.fn(async () => ({})),
      remember: vi.fn(async () => ({})),
      correct: vi.fn(async () => ({})),
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      undo: vi.fn(async () => ({})),
      setCautious: vi.fn(async () => ({})),
    }

    render(<MemoryEntry {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))

    await waitFor(() => {
      expect(screen.getAllByText('旧偏好：喜欢美式')).toHaveLength(1)
    })
    expect(screen.getAllByText('新偏好：彻底戒掉咖啡')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: zh.conflictKeepNewerBtn })).toHaveLength(1)
    expect(screen.getByText('每周订购咖啡豆')).toBeTruthy()
  })

  it('rejects resolveConflictPair instead of returning fake success when remote method is unavailable', async () => {
    const actions = bindMemoryV4EntryActions({} as never)
    await expect(
      actions.resolveConflictPair?.('old' as MemoryId, 'new' as MemoryId, 'keep_newer', new AbortController().signal),
    ).rejects.toThrow('Conflict resolution unavailable')
  })
})
