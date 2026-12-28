// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  CausalRippleAlert, MemoryContradictionPair, MemoryId, MemoryOverview, MemoryRecord,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CausalRippleAlertPanel } from '../src/client/CausalRippleAlertPanel.tsx'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { MemoryProspectivePanel } from '../src/client/MemoryProspectivePanel.tsx'
import { MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { en, NS, zh } from '../src/client/locales.ts'
import { memoryV4En, memoryV4Zh } from '../src/client/contract/locales/memory-v4.ts'
import { memoryAddress, memoryResourceProvider, ownerMemoryAddress, ownerMemoryResourceProvider } from '../src/client/resource.ts'
import type { CreateProspectiveTriggerPayload, MemoryPageView, ProspectiveTriggerItem } from '../src/client/types.ts'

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

function sampleRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: `fact-${id}` as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: 'sess-1' as SessionId, seqs: [1], detail: '对话记录', nature: 'reported' },
    createdAt: '2026-10-01T08:00:00.000Z',
    lastUsedAt: '2026-10-10T08:00:00.000Z',
    useCount: 3,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

function emptyPage(records: MemoryRecord[]): MemoryPageView {
  return {
    pending: [],
    approved: records,
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
    pendingTotal: 0,
    approvedTotal: records.length,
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
  }
}

describe('Chrono-Engram Memory 4.0 Consumer UI', () => {
  it('enforces 100% zh/en dictionary symmetry across all Memory 4.0 governance and ripple keys', () => {
    expect(Object.keys(memoryV4Zh).sort()).toEqual(Object.keys(memoryV4En).sort())
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const k of Object.keys(memoryV4Zh) as (keyof typeof memoryV4Zh)[]) {
      expect(zh[k].trim().length).toBeGreaterThan(0)
      expect(en[k].trim().length).toBeGreaterThan(0)
    }
  })

  it('renders tier, reusableKind, reuseCount, and valueScore governance metadata in MemoryRecordRow', () => {
    const rec = sampleRecord('gov-1', '严禁在生产环境使用未锁定版本的依赖', {
      tier: 'long_term',
      reusableKind: 'constraint',
      reuseCount: 5,
      valueScore: 91,
    })
    const view = render(
      <ul>
        <MemoryRecordRow
          record={rec}
          ready
          draft={undefined}
          t={t}
          correct={vi.fn(async () => ({}))}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={vi.fn(async () => ({}))}
          onEdit={vi.fn()}
          onChangeDraft={vi.fn()}
          onCancelDraft={vi.fn()}
        />
      </ul>,
    )
    const details = screen.getByRole('button', { name: zh.memoryDetails })
    expect(details.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(details)
    expect(details.getAttribute('aria-expanded')).toBe('true')
    expect(view.container.textContent).toContain(zh.tierLongTerm)
    expect(view.container.textContent).toContain(zh.reusableConstraint)
    expect(view.container.textContent).toContain(zh.reuseCountBadge.replace('{count}', '5'))
    expect(view.container.textContent).toContain(zh.valueScoreLabel.replace('{score}', '91'))
  })

  it('decouples avenloCompanion RPC calls during search/filter queries in resource providers', async () => {
    const overviewData: MemoryOverview = emptyPage([sampleRecord('r1', '喜欢手冲瑰夏咖啡')])
    const persona: PersonaRecord = {
      name: '小鱼', description: '', silent: false, growthEnabled: true, growth: [],
      style: { length: 'normal', sass: 0, playfulness: 15, proactivity: 50, cute: 0, action: 0, swearLevel: 'off', swearWords: [], filler: false, selfMock: false, custom: '' },
    }
    const companionSnapshot = {
      persona,
      current: {
        persona, growthEnabled: true, growth: [], growthPolicy: '', silent: false, proactivity: 50,
        mood: { label: '平静', current: { energy: 0.5, warmth: 0.5, calm: 0.5 }, reason: 'ok', updatedAt: 0, lastSource: null, simulated: true as const },
      },
    }
    const ownerOverview = vi.fn(async () => ({ ok: true as const, value: overviewData }))
    const ownerSearch = vi.fn(async () => ({ ok: true as const, value: overviewData }))
    const globalCurrent = vi.fn(async () => ({ ok: true as const, value: companionSnapshot }))
    const ownerProvider = ownerMemoryResourceProvider({
      avenloMemory: { ownerOverview, ownerSearch },
      avenloCompanion: { globalCurrent },
    })

    const signal = new AbortController().signal
    for await (const frame of ownerProvider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1), { signal })) {
      expect(frame.ok).toBe(true)
    }
    for await (const frame of ownerProvider.open(ownerMemoryAddress('all', 0, 0, 0, 0, 1, { text: '咖啡', source: 'all' }), { signal })) {
      expect(frame.ok && frame.value.persona?.name).toBe('小鱼')
    }
    for await (const frame of ownerProvider.open(ownerMemoryAddress('global', 0, 0, 0, 0, 1, { text: '瑰夏', source: 'all' }), { signal })) {
      expect(frame.ok && frame.value.current?.mood.label).toBe('平静')
    }
    expect(globalCurrent).toHaveBeenCalledTimes(1)
    expect(ownerSearch).toHaveBeenCalledTimes(2)

    const overview = vi.fn(async () => ({ ok: true as const, value: overviewData }))
    const sessionSearch = vi.fn(async () => ({ ok: true as const, value: overviewData }))
    const current = vi.fn(async () => ({ ok: true as const, value: companionSnapshot }))
    const sessionProvider = memoryResourceProvider({
      avenloMemory: { overview, sessionSearch },
      avenloCompanion: { current },
    })
    for await (const _frame of sessionProvider.open(memoryAddress('s-decouple' as SessionId, 0, 0, 0, 0, 1), { signal })) { /* drain */ }
    for await (const frame of sessionProvider.open(memoryAddress('s-decouple' as SessionId, 0, 0, 0, 0, 1, 'all', { text: '手冲', source: 'all' }), { signal })) {
      expect(frame.ok && frame.value.persona?.name).toBe('小鱼')
    }
    expect(current).toHaveBeenCalledTimes(1)
    expect(sessionSearch).toHaveBeenCalledTimes(1)
  })

  it('debounces rapid searchText typing by 200ms and dispatches graph projection events from toolbar button', async () => {
    const rec = sampleRecord('g-1', '已搬迁至上海工作', { tier: 'long_term', reusableKind: 'identity' })
    const addresses: string[] = []
    const pageView = { ...emptyPage([rec]), epistemicStatus: 'CONFLICTING_EVIDENCE' as const }
    const props: MemoryEntryProps = {
      t,
      view: 'session',
      sessionId: 'sess-ui-v4' as SessionId,
      useResource: ((address: string) => {
        if (address) addresses.push(address)
        return { status: address ? 'live' : 'none', value: address ? pageView : undefined }
      }) as MemoryEntryProps['useResource'],
      review: vi.fn(async () => ({})),
      remember: vi.fn(async () => ({})),
      correct: vi.fn(async () => ({})),
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      undo: vi.fn(async () => ({})),
      setCautious: vi.fn(async () => ({})),
    }

    const dispatched: Array<{ readonly type: string; readonly records?: readonly MemoryRecord[]; readonly title?: string }> = []
    const onProject = (ev: Event) => {
      const detail = (ev as CustomEvent<{ records?: readonly MemoryRecord[]; title?: string }>).detail
      dispatched.push({
        type: ev.type,
        ...(detail?.records ? { records: detail.records } : {}),
        ...(detail?.title ? { title: detail.title } : {}),
      })
    }
    const onOpenTab = (ev: Event) => { dispatched.push({ type: ev.type }) }
    window.addEventListener('avenlo:project-memory-graph', onProject)
    window.addEventListener('avenlo:open-graph-tab', onOpenTab)

    try {
      render(<MemoryEntry {...props} />)
      fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
      expect(screen.getByText(zh.epistemicConflicting)).toBeTruthy()

      const graphBtn = screen.getByRole('button', { name: zh.viewMemoryGraphBtn })
      fireEvent.click(graphBtn)
      expect(dispatched).toHaveLength(2)
      expect(dispatched[0]).toEqual({ type: 'avenlo:project-memory-graph', records: [rec], title: zh.title })
      expect(dispatched[1]).toEqual({ type: 'avenlo:open-graph-tab' })

      addresses.length = 0
      const searchBox = screen.getByRole('searchbox', { name: zh.searchMemory })
      fireEvent.change(searchBox, { target: { value: '上' } })
      fireEvent.change(searchBox, { target: { value: '上海' } })
      // Immediate burst does not emit two intermediate resource URLs before 200ms elapses
      expect(addresses.some(a => a.includes(encodeURIComponent('上海')))).toBe(false)
      await waitFor(() => {
        const last = addresses.at(-1) ?? ''
        expect(new URL(last).searchParams.get('text')).toBe('上海')
      }, { timeout: 1000 })
      expect(addresses.some(a => new URL(a).searchParams.get('text') === '上')).toBe(false)
    } finally {
      window.removeEventListener('avenlo:project-memory-graph', onProject)
      window.removeEventListener('avenlo:open-graph-tab', onOpenTab)
    }
  })

  it('drives CausalRippleAlertPanel forget, dismiss, locate, and 4-level conflict arbitration actions', () => {
    const onDeactivateTarget = vi.fn()
    const onDismissAlert = vi.fn()
    const onLocateText = vi.fn()
    const onResolveConflict = vi.fn()
    const alerts: readonly CausalRippleAlert[] = [{
      id: 'alert-1',
      createdAt: '2026-10-05T00:00:00Z',
      triggerRecordId: 'sh-1' as MemoryId,
      triggerText: '已搬迁到上海定居',
      proposals: [{
        targetRecordId: 'bj-cafe' as MemoryId,
        targetText: '常去北京国贸咖啡馆写代码',
        causedByRecordId: 'sh-1' as MemoryId,
        newFactText: '已搬迁到上海定居',
        classification: 'contradicted_consequence',
        suggestedAction: 'invalidate',
        reason: '城市迁移导致旧地点习惯失效',
        hopDistance: 1,
        sharedEntities: ['北京'],
      }],
    }]
    const contradictions: readonly MemoryContradictionPair[] = [{
      key: 'c-pair-1',
      olderId: 'old-tea' as MemoryId,
      newerId: 'new-tea' as MemoryId,
      olderText: '喜欢每日喝拿铁',
      newerText: '医生建议戒掉拿铁改喝绿茶',
      reason: 'polarity-conflict',
      signal: '咖啡偏好',
    }]

    render(
      <CausalRippleAlertPanel
        t={t}
        rippleAlerts={alerts}
        contradictions={contradictions}
        onDeactivateTarget={onDeactivateTarget}
        onDismissAlert={onDismissAlert}
        onLocateText={onLocateText}
        onResolveConflict={onResolveConflict}
      />,
    )

    expect(screen.getByText('已搬迁到上海定居')).toBeTruthy()
    expect(screen.getByText('常去北京国贸咖啡馆写代码')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.rippleDeactivateBtn }))
    fireEvent.click(screen.getByRole('button', { name: zh.rippleConfirmDeactivateBtn }))
    expect(onDeactivateTarget).toHaveBeenCalledWith('bj-cafe', 'alert-1')

    fireEvent.click(screen.getByRole('button', { name: zh.rippleDismissBtn }))
    expect(onDismissAlert).toHaveBeenCalledWith('alert-1', 'bj-cafe')

    fireEvent.click(screen.getAllByRole('button', { name: zh.rippleLocateBtn })[0]!)
    expect(onLocateText).toHaveBeenCalledWith('常去北京国贸咖啡馆写代码')

    fireEvent.click(screen.getByRole('button', { name: zh.conflictKeepNewerBtn }))
    fireEvent.click(screen.getByRole('button', { name: zh.conflictKeepOlderBtn }))
    fireEvent.click(screen.getByRole('button', { name: zh.conflictCoexistBtn }))
    expect(onResolveConflict).toHaveBeenNthCalledWith(1, 'old-tea', 'new-tea', 'keep_newer')
    expect(onResolveConflict).toHaveBeenNthCalledWith(2, 'old-tea', 'new-tea', 'keep_older')
    expect(onResolveConflict).toHaveBeenNthCalledWith(3, 'old-tea', 'new-tea', 'coexist_evolved')
  })

  it('supports time_window, recurring cadence, snooze, and workspaceId passthrough in MemoryProspectivePanel', async () => {
    const list: ProspectiveTriggerItem[] = [{
      id: 'pm-tw-1',
      triggerType: 'time_window',
      condition: '09:00..18:00',
      actionPrompt: '检查回归流水线状态',
      cadence: 'recurring',
      status: 'armed',
      workspaceId: 'ws-alpha',
      fireCount: 0,
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
    }]
    const listTriggers = vi.fn(async () => [...list])
    const addTrigger = vi.fn(async (input: CreateProspectiveTriggerPayload) => {
      const created: ProspectiveTriggerItem = {
        id: 'pm-tw-2',
        ...input,
        cadence: input.cadence ?? 'once',
        status: 'armed',
        fireCount: 0,
        createdAt: '2026-10-02T00:00:00Z',
        updatedAt: '2026-10-02T00:00:00Z',
      }
      list.push(created)
      return created
    })
    const resolveTrigger = vi.fn(async (id: string) => list.find(x => x.id === id))
    const snoozeTrigger = vi.fn(async (id: string, snoozeUntil: string) => {
      const target = list.find(x => x.id === id)
      return target ? { ...target, status: 'snoozed' as const, snoozeUntil } : undefined
    })
    const removeTrigger = vi.fn(async () => true)

    render(
      <MemoryProspectivePanel
        t={t}
        workspaceId="ws-alpha"
        listTriggers={listTriggers}
        addTrigger={addTrigger}
        resolveTrigger={resolveTrigger}
        snoozeTrigger={snoozeTrigger}
        removeTrigger={removeTrigger}
      />,
    )

    const reminderToggle = screen.getByText(zh.prospectivePanelTitle)
    expect(reminderToggle.closest('details')?.open).toBe(false)
    fireEvent.click(reminderToggle)
    expect(reminderToggle.closest('details')?.open).toBe(true)
    await waitFor(() => { expect(screen.getByText('09:00..18:00')).toBeTruthy() })
    expect(listTriggers).toHaveBeenCalledWith(expect.any(AbortSignal), 'ws-alpha')

    await act(async () => {
      fireEvent.change(screen.getByLabelText(zh.prospectiveTypeLabel), { target: { value: 'time_window' } })
      fireEvent.change(screen.getByLabelText(zh.prospectiveCadenceLabel), { target: { value: 'recurring' } })
      fireEvent.change(screen.getByLabelText(zh.prospectiveConditionPlaceholder), { target: { value: '14:00..16:00' } })
      fireEvent.change(screen.getByLabelText(zh.prospectiveActionPlaceholder), { target: { value: '同步团队进度' } })
      fireEvent.click(screen.getByRole('button', { name: zh.prospectiveAddBtn }))
    })
    expect(addTrigger).toHaveBeenCalledWith(
      { triggerType: 'time_window', condition: '14:00..16:00', actionPrompt: '同步团队进度', cadence: 'recurring' },
      expect.any(AbortSignal),
      'ws-alpha',
    )

    await act(async () => {
      fireEvent.click(within(screen.getByText('09:00..18:00').closest('[data-trigger-id]')!).getByRole('button', { name: zh.prospectiveSnoozeBtn }))
    })
    expect(snoozeTrigger).toHaveBeenCalledWith('pm-tw-1', expect.any(String), expect.any(AbortSignal), 'ws-alpha')
  })

  it('lets users switch between 状态变更 (change) and 纠错 (correct) intent in the inline MemoryRecordRow editor', async () => {
    const rec = sampleRecord('intent-1', '住在杭州西湖区')
    const pageView = emptyPage([rec])
    const correct = vi.fn(async () => ({}))
    const correctWithIntent = vi.fn(async () => ({}))
    const props: MemoryEntryProps = {
      t,
      view: 'session',
      sessionId: 'sess-intent-ui' as SessionId,
      useResource: ((address: string) => ({
        status: address ? 'live' : 'none',
        value: address ? pageView : undefined,
      })) as MemoryEntryProps['useResource'],
      review: vi.fn(async () => ({})),
      remember: vi.fn(async () => ({})),
      correct,
      correctWithIntent,
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      undo: vi.fn(async () => ({})),
      setCautious: vi.fn(async () => ({})),
    }

    render(<MemoryEntry {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))
    fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.edit }))

    const changeBtn = screen.getByRole('button', { name: zh.correctionIntentChange })
    const correctBtn = screen.getByRole('button', { name: zh.correctionIntentCorrect })
    expect(changeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(correctBtn.getAttribute('aria-pressed')).toBe('false')

    fireEvent.change(screen.getByRole('textbox', { name: zh.memoryText }), { target: { value: '已搬去上海徐汇区' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.saveCorrection })) })
    expect(correctWithIntent).toHaveBeenLastCalledWith('intent-1', '已搬去上海徐汇区', undefined, 'change', expect.any(AbortSignal))
    expect(correct).not.toHaveBeenCalled()

    // Re-open editor and explicitly choose 'correct' (纠错)
    fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.edit }))
    fireEvent.click(screen.getByRole('button', { name: zh.correctionIntentCorrect }))
    expect(screen.getByRole('button', { name: zh.correctionIntentCorrect }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: zh.correctionIntentChange }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.change(screen.getByRole('textbox', { name: zh.memoryText }), { target: { value: '更正：住在杭州滨江区' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.saveCorrection })) })
    expect(correctWithIntent).toHaveBeenLastCalledWith('intent-1', '更正：住在杭州滨江区', undefined, 'correct', expect.any(AbortSignal))
    expect(correct).not.toHaveBeenCalled()
  })
})
