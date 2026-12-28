// @vitest-environment jsdom
/** Tests covering Phase-2 platform wiring, SQLite personal-todo fallback, Companion prop handoffs, and Memory/History P0/P1/P2 fixes. */
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GrowthId, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryHealthReport, MemoryId, MemoryOwnerCommand, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionPage, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import type {
  CompanionLifeHeroSnapshot,
  CompanionRelationshipMilestone,
  MemoryOwnerInjected,
  MemoryPageView,
  PersonaTreeView,
} from '../src/client/types.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'
import { unusedGlobalStandardProps } from './test-global-props.client.ts'

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

const contributions: TypertRemoteContribution[] = [
  { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
  { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
]

function translate(key: MemoryKey, params?: Record<string, string | number>): string {
  let out: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      out = out.replaceAll(`{${name}}`, String(value))
    }
  }
  return out
}

function makePersona(): PersonaRecord {
  return {
    name: '大肥鱼',
    description: '温柔但靠谱的书桌搭子',
    silent: false,
    growthEnabled: true,
    growth: [],
    style: {
      length: 'normal',
      sass: 1,
      playfulness: 45,
      proactivity: 55,
      cute: 0,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: false,
      custom: '',
    },
  }
}

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: `fact-${id}` as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: 'sess-main' as SessionId, seqs: [1], detail: '对话原话', nature: 'reported' },
    createdAt: '2026-12-01T08:00:00.000Z',
    lastUsedAt: '2026-12-10T08:00:00.000Z',
    useCount: 2,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

function makePageView(overrides: Partial<MemoryPageView> = {}): MemoryPageView {
  const persona = makePersona()
  const rec = makeRecord('m-1', '喜欢手冲埃塞俄比亚浅烘豆')
  return {
    pending: [],
    approved: [rec],
    history: [makeRecord('h-1', '旧版本：喜欢美式咖啡', { status: 'superseded' })],
    evolutions: [],
    recent: [],
    cautious: false,
    pendingTotal: 0,
    approvedTotal: 1,
    historyTotal: 1,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: 0,
    historyPage: 0,
    evolutionPage: 0,
    pendingPages: 1,
    approvedPages: 1,
    historyPages: 1,
    evolutionPages: 1,
    persona,
    current: {
      persona: { name: persona.name, description: persona.description, style: persona.style },
      silent: false,
      proactivity: 55,
      growthEnabled: true,
      growthPolicy: '',
      growth: [],
      mood: {
        simulated: true,
        label: '轻快',
        reason: '刚刚一起修好了一个棘手 Bug，很有成就感',
        current: { energy: 0.8, warmth: 0.75, calm: 0.7 },
        updatedAt: Date.now(),
        lastSource: null,
      },
      vitals: {
        simulated: true,
        current: { hunger: 0.2, thirst: 0.3, sleepiness: 0.2 },
        label: '精神充沛',
        hints: [],
        updatedAt: Date.now(),
        lastSource: null,
      },
    },
    ...overrides,
  }
}

function makeSixMilestones(): readonly CompanionRelationshipMilestone[] {
  return [
    { id: 'ms-1', title: '初次相遇', detail: '建立第一次陪伴连接', achieved: true, achievedAt: 1_700_000_000_000 },
    { id: 'ms-2', title: '共同记忆破十', detail: '记下 10 条长期默契', achieved: true, achievedAt: 1_700_100_000_000 },
    { id: 'ms-3', title: '首次兑现约定', detail: '一起完成第一项约定', achieved: true, achievedAt: 1_700_200_000_000 },
    { id: 'ms-4', title: '第一篇日记', detail: '写下第一篇专属日记', achieved: true, achievedAt: 1_700_300_000_000 },
    { id: 'ms-5', title: '深夜共学', detail: '完成一次互动实验台探索', achieved: false },
    { id: 'ms-6', title: '三十天默契', detail: '连续相伴满 30 天', achieved: false },
  ]
}

function makeHeroSnapshot(overrides: Partial<CompanionLifeHeroSnapshot> = {}): CompanionLifeHeroSnapshot {
  return {
    name: '大肥鱼',
    silent: false,
    moodLabel: '轻快',
    vitals: { hunger: 0.2, thirst: 0.3, sleepiness: 0.2, label: '精神充沛' },
    ambientNow: {
      simulated: true,
      activity: '写代码',
      location: '书桌',
      start: '10:00',
      end: '12:00',
      resting: 'awake',
      duePromises: [],
      timeline: [{ title: '写代码', location: '书桌', start: '10:00', end: '12:00', kind: 'routine', active: true }],
      summary: '书桌 · 写代码',
    },
    relationship: {
      stageId: 'partner',
      stageLabel: '并肩搭子',
      toneHint: '自然默契',
      score: 68,
      progressPercent: 68,
      nextStageLabel: '心照不宣',
      companionDays: 14,
      promisesKept: 3,
      milestones: makeSixMilestones(),
    },
    autoScheduleEnabled: true,
    diaryHour: 23,
    vibePreset: 'normal-buddy',
    teachingStyle: 'balanced',
    diaryCount: 7,
    latestDiary: {
      id: 'diary-2026-12-23',
      date: '2026-12-23',
      moodLabel: '温暖',
      snippet: '今天一起把内存检索和待办同步理顺了，书桌前暖烘烘的。',
      createdAt: 1_766_500_000_000,
    },
    lifeSchedulerStatus: {
      autoEnabled: true,
      lastRunAt: 1_766_490_000_000,
      lastDiaryDate: '2026-12-23',
      lastDreamDate: '2026-12-23',
      lastSkipReason: 'completed',
      lastError: null,
      nextWakeupAt: 1_766_576_400_000,
    },
    ...overrides,
  }
}

async function createMountFixture(companionRemote: Record<string, unknown>, petRemote?: Record<string, unknown>) {
  const ctx = new Context()
  class FakeRemote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount() { return async () => {} }
  }
  new FakeRemote()
  ctx.provide('sessions', { binding: vi.fn(), subagentAddress: vi.fn() } as never)
  ctx.provide('remote:avenloMemory', {
    review: vi.fn(),
    overview: vi.fn(),
    ownerOverview: vi.fn(),
    prepareOwner: vi.fn(),
    commitOwner: vi.fn(),
    cancelOwner: vi.fn(),
    requestReview: vi.fn(),
    verifyLedger: vi.fn(),
  } as never)
  ctx.provide('remote:avenloCompanion', companionRemote as never)
  if (petRemote !== undefined) {
    ctx.provide('remote:avenloPet' as never, petRemote as never)
  }
  ctx.provide('locale', new LocaleRuntime(ctx))
  class FakeResources extends Service {
    constructor() { super(ctx, 'resources') }
    register = vi.fn(() => () => {})
  }
  new FakeResources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  const fiber = ctx.plugin({ inject: [...inject], apply: inner => mountMemoryUi(inner, contributions) })
  await fiber
  const pageEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
  assert(pageEntry?.inject !== undefined)
  const injected = Reflect.apply(pageEntry.inject, undefined, []) as Partial<MemoryOwnerInjected>
  return { ctx, fiber, injected }
}

function makeOwnerPageProps(
  pageView: MemoryPageView,
  overrides: Partial<CompanionPageProps> = {},
): { props: CompanionPageProps; addresses: string[] } {
  const addresses: string[] = []
  const lifeView = lifestyleFixture()
  const baseProps: CompanionPageProps = {
    ...unusedGlobalStandardProps(),
    t: translate as CompanionPageProps['t'],
    useResource: ((address: string) => {
      if (address) addresses.push(address)
      return {
        status: address ? 'live' : 'none',
        value: address.includes('avenlolifestyle') ? lifeView : pageView,
      }
    }) as CompanionPageProps['useResource'],
    useSessions: ((select: (state: unknown) => unknown) => select({ byId: {} })) as CompanionPageProps['useSessions'],
    useWorkspaces: ((select: (state: unknown) => unknown) => select({ items: [] })) as CompanionPageProps['useWorkspaces'],
    companionActions: {
      savePersona: vi.fn(async () => pageView.persona!),
      setGrowthEnabled: vi.fn(async () => {}),
      addGrowth: vi.fn(async () => ({ id: 'g-new' as GrowthId, retained: true, evicted: [] })),
      editGrowth: vi.fn(async () => pageView.persona!),
      removeGrowth: vi.fn(async () => pageView.persona!),
      applyLife: vi.fn(async () => {}),
    },
    prepareMemory: vi.fn(async (command: MemoryOwnerCommand) => ({
      id: 'plan-1',
      requiresConfirmation: false,
      summary: 'ok',
      before: [],
      after: [],
      command,
    })),
    commitMemory: vi.fn(async () => ({})),
    cancelMemory: vi.fn(async () => {}),
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) Reflect.set(baseProps, key, value)
  }
  return { props: baseProps, addresses }
}

describe('Phase 2: Host Mount Wiring & Personal Todo SQLite Fallback', () => {
  it('preserves diaryCount, latestDiary, and lifeSchedulerStatus in getLifeHeroSnapshot and wires PersonaTree + Rhythm remotes', async () => {
    const heroSnap = makeHeroSnapshot()
    const treeView: PersonaTreeView = {
      roots: [],
      traits: [],
      patterns: [],
      evidences: [],
      subjectiveInsights: [],
      needsReviewCount: 2,
      demotedCount: 1,
    }
    const rhythmSummary = {
      hasSummary: true,
      recordedDays: 5,
      sampleDays: 5,
      totalBuckets: 42,
      activeStartHour: 9,
      activeEndHour: 23,
      peakFocusHours: [10, 15],
      peakRelaxHours: [21],
      pacingHint: '上午 10 点前后最专注',
    }
    const getLifeHeroSnapshot = vi.fn(async () => ({ ok: true as const, value: heroSnap }))
    const getPersonaTree = vi.fn(async () => ({ ok: true as const, value: treeView }))
    const resolveGrowthReview = vi.fn(async () => ({ ok: true as const, value: { persona: makePersona(), tree: treeView } }))
    const getUserRhythmSummary = vi.fn(async () => ({ ok: true as const, value: rhythmSummary }))
    const clearUserRhythm = vi.fn(async () => ({ ok: true as const, value: { cleared: true, removedDays: 5 } }))

    const { ctx, injected } = await createMountFixture({
      persona: vi.fn(),
      getLifeHeroSnapshot,
      getPersonaTree,
      resolveGrowthReview,
      getUserRhythmSummary,
      clearUserRhythm,
    })

    try {
      const sig = new AbortController().signal
      const parsed = await injected.companionActions?.getLifeHeroSnapshot?.(sig, 'root-1')
      expect(parsed?.diaryCount).toBe(7)
      expect(parsed?.latestDiary).toEqual(heroSnap.latestDiary)
      expect(parsed?.lifeSchedulerStatus).toEqual(heroSnap.lifeSchedulerStatus)

      await expect(injected.companionActions?.getPersonaTree?.(sig)).resolves.toEqual(treeView)
      expect(getPersonaTree).toHaveBeenCalledWith(sig)

      const resolved = await injected.companionActions?.resolveGrowthReview?.('g-1' as GrowthId, 'confirm', sig)
      expect(resolved?.tree.needsReviewCount).toBe(2)
      expect(resolveGrowthReview).toHaveBeenCalledWith('g-1', 'confirm', sig)

      await expect(injected.companionActions?.getUserRhythmSummary?.(sig)).resolves.toEqual(rhythmSummary)
      expect(getUserRhythmSummary).toHaveBeenCalledWith(sig)

      await expect(injected.companionActions?.clearUserRhythm?.(sig)).resolves.toEqual({ cleared: true, removedDays: 5 })
      expect(clearUserRhythm).toHaveBeenCalledWith(sig)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('[P0] falls back to remote.avenloCompanion SQLite personal todos when remote.avenloPet is absent', async () => {
    const listPersonalTodos = vi.fn(async () => ({
      ok: true as const,
      value: [{ id: 'todo-sql-1', text: '提交周报', dueAt: 1_766_600_000_000, done: false, createdAt: 10, updatedAt: 42 }],
    }))
    const addPersonalTodo = vi.fn(async () => ({
      ok: true as const,
      value: { id: 'todo-sql-2', text: '买咖啡豆', dueAt: null, done: false, createdAt: 50, updatedAt: 50 },
    }))
    const updatePersonalTodo = vi.fn(async () => ({
      ok: true as const,
      value: { id: 'todo-sql-1', text: '提交周报（含指标）', dueAt: null, done: false, createdAt: 10, updatedAt: 60 },
    }))
    const togglePersonalTodo = vi.fn(async () => ({
      ok: true as const,
      value: { id: 'todo-sql-1', text: '提交周报', dueAt: 1_766_600_000_000, done: true, createdAt: 10, updatedAt: 61 },
    }))
    const removePersonalTodo = vi.fn(async () => ({ ok: true as const, value: 1 }))

    const { ctx, injected } = await createMountFixture({
      persona: vi.fn(),
      listPersonalTodos,
      addPersonalTodo,
      updatePersonalTodo,
      togglePersonalTodo,
      removePersonalTodo,
    })

    try {
      assert(injected.todoActions !== undefined)
      const sig = new AbortController().signal
      expect(injected.todoActions.available()).toBe(true)

      const list = await injected.todoActions.list(sig)
      expect(list).toEqual([{ id: 'todo-sql-1', text: '提交周报', dueAt: 1_766_600_000_000, done: false, updatedAt: 42 }])
      expect(listPersonalTodos).toHaveBeenCalledWith(sig)

      await injected.todoActions.add({ text: '买咖啡豆', dueAt: null }, sig)
      expect(addPersonalTodo).toHaveBeenCalledWith({ text: '买咖啡豆', dueAt: null }, sig)

      // Done-only patch uses togglePersonalTodo when available
      await injected.todoActions.update('todo-sql-1', { done: true }, 42, sig)
      expect(togglePersonalTodo).toHaveBeenCalledWith('todo-sql-1', true, 42, sig)
      expect(updatePersonalTodo).not.toHaveBeenCalled()

      // Text/dueAt patch uses updatePersonalTodo
      await injected.todoActions.update('todo-sql-1', { text: '提交周报（含指标）', dueAt: null }, 61, sig)
      expect(updatePersonalTodo).toHaveBeenCalledWith('todo-sql-1', { text: '提交周报（含指标）', dueAt: null }, 61, sig)

      await injected.todoActions.remove('todo-sql-1', 60, sig)
      expect(removePersonalTodo).toHaveBeenCalledWith('todo-sql-1', 60, sig)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('Phase 2: Companion Prop Handoff & Memory/History P0/P1/P2 Fixes', () => {
  it('routes Hero lifestyle tab actions, surfaces moodReason, passes 6 milestones into Lifestyle, and wires subscribeChanges into Todo/Promises', async () => {
    const pageView = makePageView()
    const heroSnap = makeHeroSnapshot()
    const getLifeHeroSnapshot = vi.fn(async () => heroSnap)
    const listeners = new Set<() => void>()
    const subscribeChanges = vi.fn((refresh: () => void, signal: AbortSignal) => {
      listeners.add(refresh)
      signal.addEventListener('abort', () => { listeners.delete(refresh) }, { once: true })
    })
    let todoCalls = 0
    const todoActions = {
      available: () => true,
      list: vi.fn(async () => {
        todoCalls += 1
        return [{ id: 't-1', text: `待办刷新 #${String(todoCalls)}`, dueAt: null, done: false, updatedAt: todoCalls }]
      }),
      add: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
    }
    const { props } = makeOwnerPageProps(pageView, {
      subscribeChanges,
      todoActions,
      companionActions: {
        savePersona: vi.fn(async () => pageView.persona!),
        setGrowthEnabled: vi.fn(async () => {}),
        addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
        editGrowth: vi.fn(async () => pageView.persona!),
        removeGrowth: vi.fn(async () => pageView.persona!),
        getLifeHeroSnapshot,
        applyLife: vi.fn(async () => {}),
      },
    })

    render(<CompanionPage {...props} />)
    // mood.reason is surfaced via CompanionLifeHero without duplicating CompanionSettings mood meters
    expect((await screen.findAllByText('刚刚一起修好了一个棘手 Bug，很有成就感')).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByRole('meter', { name: zh.energy })).toBeNull()

    // Opening the schedule preview must not navigate away until the full plan is requested.
    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: zh.heroRhythmOpenSchedule })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmOpenSchedule }))
    expect(screen.getByRole('tab', { name: zh.lifeLifestyleTab }).getAttribute('aria-selected')).toBe('true')
    expect((await screen.findByRole('tab', { name: zh.lifeRoutine })).getAttribute('aria-selected')).toBe('true')

    // Switch to Diary/Life sub-tab -> receives exact 6 backend milestones instead of drifting to 5
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
    await waitFor(() => {
      const milestonesCard = screen.getByRole('region', { name: zh.lifeMilestonesTitle })
      expect(within(milestonesCard).getByText('4 / 6')).toBeTruthy()
      expect(within(milestonesCard).getByText('三十天默契')).toBeTruthy()
    })

    // Switch to Todos tab -> subscribeChanges is wired to PersonalTodos & CompanionPromises
    fireEvent.click(screen.getByRole('tab', { name: zh.todoTab }))
    await waitFor(() => {
      expect(screen.getByText('待办刷新 #1')).toBeTruthy()
    })
    act(() => {
      for (const notify of listeners) notify()
    })
    await waitFor(() => {
      expect(todoActions.list.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  it('[P0-1] distinguishes filtered counts from total and shows explicit disabled tooltip when no active session exists for 整理记忆', async () => {
    const pageView = makePageView({ approvedTotal: 2, historyTotal: 1, evolutionTotal: 0 })
    const requestReview = vi.fn(async () => ({ text: '- 建议合并咖啡偏好' }))
    const { props } = makeOwnerPageProps(pageView, { requestReview })

    const view = render(<CompanionPage {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    expect(screen.getByText('共 2 条结果')).toBeTruthy()

    // Apply category filter -> count badge & subtitle explicitly signal filtered view
    fireEvent.click(screen.getByRole('button', { name: zh.ai_background }))
    expect(screen.getByText(translate('filteredResultCount', { count: 2 }))).toBeTruthy()
    expect(screen.getByText(translate('summaryLineFiltered', { approved: 2, history: 1, evolution: 0 }))).toBeTruthy()

    // Switch to History & Evolution -> inherited filter pill, filtered count, and honest disabled tooltip without session
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    fireEvent.click(await screen.findByRole('tab', { name: `${zh.changesTab} 1` }))
    expect(screen.getByText(`${zh.memoryAppliedFilters} · ${zh.ai_background}`)).toBeTruthy()
    expect(screen.getByText(translate('filteredResultCount', { count: 1 }))).toBeTruthy()
    const reviewBtn = screen.getByRole('button', { name: zh.memoryReviewAction })
    expect(reviewBtn).toHaveProperty('disabled', true)
    expect(reviewBtn.getAttribute('title')).toBe(zh.memoryReviewNeedSession)
    // Keyboard focus & pointer hover/click on the disabled button wrapper expose portal Tooltip (not mouse-only title)
    const reviewWrapper = reviewBtn.parentElement
    assert(reviewWrapper !== null)
    expect(reviewWrapper.getAttribute('tabindex')).toBe('0')
    fireEvent.pointerEnter(reviewWrapper)
    await waitFor(() => {
      expect(screen.getByRole('tooltip').textContent).toContain(zh.memoryReviewNeedSession)
    })
    fireEvent.pointerLeave(reviewWrapper)
    view.unmount()

    // With an active main session, running 整理记忆 displays clear session-scope note
    const target = 'root-live-1' as SessionId
    const withSession = makeOwnerPageProps(pageView, {
      requestReview,
      useSessions: ((select: (state: unknown) => unknown) => select({
        byId: { [target]: { id: target, updatedAt: 100, retainedBy: { mainView: 1 } } },
      })) as CompanionPageProps['useSessions'],
    })
    render(<CompanionPage {...withSession.props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    fireEvent.click(screen.getByText(zh.growthHubMaintenanceSummary))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.memoryReviewAction }))
    })
    const region = screen.getByRole('region', { name: zh.memoryReviewTitle })
    expect(within(region).getByText(zh.memoryReviewScopeNote)).toBeTruthy()
    expect(within(region).getByText(/建议合并咖啡偏好/u)).toBeTruthy()
  })

  it('[P0-2] removes the dead local-card scan stub button while keeping ledger verification intact', async () => {
    const pageView = makePageView()
    const scanLocalCardEdits = vi.fn(async () => ({
      scannedFiles: 0,
      diffs: [],
      bulkDeleteTripped: false,
      deletedRatio: 0,
      readOnlyExport: true,
    }))
    const { props } = makeOwnerPageProps(pageView, { scanLocalCardEdits })

    render(<CompanionPage {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    fireEvent.click(screen.getByText(zh.growthHubMaintenanceSummary))
    expect(await screen.findByRole('button', { name: zh.ledgerAction })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '检查本地导出' })).toBeNull()
    expect(scanLocalCardEdits).not.toHaveBeenCalled()
  })

  it('[P1] clears stale category/scope/domain filters when jumpToSearch locates a topic or conflict', async () => {
    const pageView = makePageView()
    const healthReport: MemoryHealthReport = {
      generatedAt: '2026-12-23T00:00:00Z',
      score: 82,
      grade: 'attention',
      summary: {
        activeCount: 4,
        coreCoveredCount: 3,
        indexedOverflowCount: 0,
        topicBucketCount: 1,
        duplicateClusterCount: 0,
        contradictionCount: 1,
        attentionCount: 0,
        rotCandidateCount: 0,
      },
      duplicates: [],
      contradictions: [{
        key: 'pair-locate',
        olderId: 'c-old' as MemoryId,
        newerId: 'c-new' as MemoryId,
        olderText: '旧习惯：只喝美式',
        newerText: '新习惯：改喝手冲浅烘',
        reason: 'polarity-conflict',
        signal: '咖啡偏好',
      }],
      needsAttention: [],
      rotCandidates: [],
      topicBuckets: [],
    }
    const { props, addresses } = makeOwnerPageProps(pageView, {
      inspectHealth: vi.fn(async () => healthReport),
    })

    const view = render(<CompanionPage {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    fireEvent.click(screen.getByRole('button', { name: zh.ai_background }))
    fireEvent.click(screen.getByRole('button', { name: zh.filterScopeWorkspace }))
    fireEvent.click(screen.getByRole('button', { name: zh.domainStudy }))

    await waitFor(() => {
      expect(view.container.querySelector('[data-health-section="contradictions"] summary')).toBeTruthy()
    })
    const summary = view.container.querySelector('[data-health-section="contradictions"] summary')
    assert(summary !== null)
    fireEvent.click(summary)
    fireEvent.click(screen.getByRole('button', { name: zh.healthContradictionLocate }))

    await waitFor(() => {
      const last = new URL(addresses.findLast(addr => addr.startsWith('dsh-resource://avenloowner/'))!)
      expect(last.pathname).toMatch(/^\/all\//u)
      expect(last.searchParams.get('text')).toBe('咖啡偏好')
      expect(last.searchParams.get('category')).toBe('all')
      expect(last.searchParams.get('source')).toBe('all')
      expect(last.searchParams.get('domain')).toBeNull()
    })
    expect(screen.getByRole('button', { name: zh.filterCategoryAll }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: zh.filterScopeAll }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: zh.domainAll }).getAttribute('aria-pressed')).toBe('true')
  })

  it('[P1 #112] scopes historyStatusFilter to History tab so switching back to Memory restores unfiltered historyTotal', async () => {
    const unfilteredView = makePageView({ approvedTotal: 10, historyTotal: 25, evolutionTotal: 0 })
    const filteredHistoryView = makePageView({ approvedTotal: 10, historyTotal: 2, evolutionTotal: 0 })
    const addresses: string[] = []
    const { props } = makeOwnerPageProps(unfilteredView, {
      useResource: ((address: string) => {
        if (address) addresses.push(address)
        const isDeletedFilter = address.includes('historyStatus=deleted')
        return { status: address ? 'live' : 'none', value: isDeletedFilter ? filteredHistoryView : unfilteredView }
      }) as CompanionPageProps['useResource'],
    })

    render(<CompanionPage {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    fireEvent.click(await screen.findByRole('tab', { name: `${zh.changesTab} 25` }))
    fireEvent.click(screen.getByRole('button', { name: zh.statusDeleted }))
    const historyAddr = new URL(addresses.findLast(addr => addr.startsWith('dsh-resource://avenloowner/'))!)
    expect(historyAddr.searchParams.get('historyStatus')).toBe('deleted')
    expect(screen.getByText(translate('summaryLineFiltered', { approved: 10, history: 2, evolution: 0 }))).toBeTruthy()

    // Switching back to Memory must reset queryState.historyStatus to 'all' so header shows true 25 changes
    fireEvent.click(screen.getByRole('tab', { name: zh.currentTab }))
    const currentAddr = new URL(addresses.findLast(addr => addr.startsWith('dsh-resource://avenloowner/'))!)
    expect(currentAddr.searchParams.get('historyStatus')).not.toBe('deleted')
    expect(screen.getByText(translate('summaryLine', { approved: 10, history: 25, evolution: 0 }))).toBeTruthy()
    expect(screen.queryByText(translate('summaryLineFiltered', { approved: 10, history: 2, evolution: 0 }))).toBeNull()

    // Returning to History restores the user's chosen historyStatusFilter
    fireEvent.click(screen.getByRole('tab', { name: zh.historyTab }))
    const backToHistoryAddr = new URL(addresses.findLast(addr => addr.startsWith('dsh-resource://avenloowner/'))!)
    expect(backToHistoryAddr.searchParams.get('historyStatus')).toBe('deleted')
    expect(screen.getByText(translate('summaryLineFiltered', { approved: 10, history: 2, evolution: 0 }))).toBeTruthy()
  })

  it('[P2] softens cryptic Memory/History copy while preserving 100% zh/en key parity and forbidden-word guards', () => {
    expect(zh.ledgerAction).toBe('账本核对')
    expect(zh.memScenesLabel).toBe('高频话题')
    expect(zh.ripplePanelTitle).toBe('关联记忆变动提醒')
    expect('scanLocalCardsAction' in zh).toBe(false)
    expect('commitLocalCardsAction' in en).toBe(false)
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    const allValues = [...Object.values(zh), ...Object.values(en)].join('\n')
    expect(allValues).not.toContain('账本校验')
    expect(allValues).not.toContain('files/cards/*.md')
  })
})
