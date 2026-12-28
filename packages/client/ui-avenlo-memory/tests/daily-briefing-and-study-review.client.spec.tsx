// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { CompanionCapsuleDeck } from '../src/client/CompanionCapsule.tsx'
import { CompanionLifeHero } from '../src/client/CompanionLifeHero.tsx'
import { MemoryEntry } from '../src/client/MemoryEntry.tsx'
import { StudyReviewModal } from '../src/client/StudyReviewModal.tsx'
import { en, type NS, zh } from '../src/client/locales.ts'
import {
  readDailyBriefingFromRemotes,
  readProactiveBudgetFromRemotes,
  writeProactiveBudgetToRemotes,
} from '../src/client/mount.ts'
import type {
  CompanionDailyBriefingItem,
  CompanionLifeHeroSnapshot,
  MemoryDueStudyReviewItem,
  MemoryPageView,
} from '../src/client/types.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

function buildHeroSnapshot(): CompanionLifeHeroSnapshot {
  return {
    name: '大肥鱼',
    silent: false,
    moodLabel: '元气满满',
    vitals: { hunger: 0.2, thirst: 0.2, sleepiness: 0.2, label: '状态不错' },
    ambientNow: {
      simulated: true,
      activity: '窝在书桌旁写笔记',
      location: '窗边小窝',
      start: '09:00',
      end: '11:00',
      resting: 'awake',
      duePromises: [],
      timeline: [],
      summary: '正在书桌旁安静陪你处理任务',
    },
    relationship: {
      stageId: 'partner',
      stageLabel: '并肩搭子',
      toneHint: '自然熟稔',
      score: 150,
      progressPercent: 60,
      companionDays: 12,
      promisesKept: 3,
      milestones: [],
    },
    autoScheduleEnabled: true,
    diaryHour: 23,
    vibePreset: 'normal-buddy',
  }
}

function makeStudyRecord(id: string, topic: string, text: string): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: id as MemoryId,
    category: 'user_fact',
    text,
    domain: 'study',
    kind: 'mistake',
    topic,
    mastery: 'weak',
    createdAt: '2026-12-01T10:00:00.000Z',
    lastUsedAt: '2026-12-02T10:00:00.000Z',
    useCount: 1,
    status: 'active',
    approvedBy: 'owner',
    scope: { kind: 'global' },
    source: { kind: 'owner-ui', operationId: `op-${id}`, detail: '手动记录', nature: 'reported' },
  }
}

function makeOverview(): MemoryPageView {
  return {
    pending: [],
    approved: [makeStudyRecord('study-1', '二分查找边界', '闭区间写法循环条件应是 left <= right')],
    recent: [],
    history: [],
    evolutions: [],
    pendingTotal: 0,
    approvedTotal: 1,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    pendingPages: 0,
    approvedPage: 0,
    approvedPages: 1,
    historyPage: 0,
    historyPages: 0,
    evolutionPage: 0,
    evolutionPages: 0,
    cautious: false,
  }
}

describe('Daily briefing, active-recall study review, memory suggestions, and pet-less proactive budget', () => {
  it('hides Today’s Briefing card when empty and supports one-click completion and navigation when items exist', async () => {
    const emptyView = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        dailyBriefing={[]}
      />,
    )
    expect(emptyView.container.querySelector('[data-avenlo-daily-briefing]')).toBeNull()
    emptyView.unmount()

    const todoUpdate = vi.fn(async () => {})
    const applyLife = vi.fn(async () => {})
    const onOpenTodos = vi.fn()
    const onOpenLifestyle = vi.fn()
    const onOpenMemory = vi.fn()
    const onOpenStudyReview = vi.fn()

    const items: CompanionDailyBriefingItem[] = [
      {
        id: 'todo:t-1',
        source: 'pet-todo',
        text: '提交本周项目进度',
        triggerCue: 'due-soon',
        priority: 88,
        rawId: 't-1',
        updatedAt: 1700000001,
      },
      {
        id: 'promise:p-1',
        source: 'companion-promise',
        text: '今晚一起梳理记忆模块',
        targetDate: '2026-12-08',
        triggerCue: 'time-window',
        priority: 72,
        rawId: 'p-1',
      },
      {
        id: 'mem:m-1',
        source: 'memory-promise',
        text: '周末一起看架构演讲',
        triggerCue: 'return-greeting',
        priority: 31,
        rawId: 'm-1',
      },
    ]

    render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        dailyBriefing={items}
        actions={{ applyLife }}
        todoActions={{
          available: () => true,
          list: async () => [],
          add: async () => {},
          update: todoUpdate,
          remove: async () => {},
        }}
        dueStudyReviewCount={2}
        onOpenStudyReview={onOpenStudyReview}
        onOpenTodos={onOpenTodos}
        onOpenLifestyle={onOpenLifestyle}
        onOpenMemory={onOpenMemory}
      />,
    )

    const card = screen.getByRole('region', { name: '今日简报' })
    expect(within(card).getByText('提交本周项目进度')).toBeTruthy()
    expect(within(card).getByText('今晚一起梳理记忆模块')).toBeTruthy()
    expect(within(card).getByText('周末一起看架构演讲')).toBeTruthy()

    // One-click complete pet todo & companion promise
    fireEvent.click(within(card).getByRole('button', { name: '标记「提交本周项目进度」为已完成' }))
    await waitFor(() => {
      expect(todoUpdate).toHaveBeenCalledWith('t-1', { done: true }, 1700000001, expect.any(AbortSignal))
    })
    expect(within(card).queryByText('提交本周项目进度')).toBeNull()

    fireEvent.click(within(card).getByRole('button', { name: '标记「今晚一起梳理记忆模块」为已完成' }))
    await waitFor(() => {
      expect(applyLife).toHaveBeenCalledWith(
        { kind: 'promise-status', id: 'p-1', status: 'done' },
        expect.any(AbortSignal),
      )
    })

    // One-click jump to memory page & hero due review trigger
    fireEvent.click(within(card).getByRole('button', { name: '查看「周末一起看架构演讲」所在页面' }))
    expect(onOpenMemory).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: '开始自测' }))
    expect(onOpenStudyReview).toHaveBeenCalledOnce()
  })

  it('runs the full active-recall self-test modal (masked -> reveal -> rate -> next -> completion) and settles/dismisses memory suggestions', async () => {
    const dueQueue: MemoryDueStudyReviewItem[] = [
      {
        record: makeStudyRecord('study-1', '二分查找边界', '闭区间写法循环条件应是 left <= right，收缩边界需加减 1'),
        urgency: 0.85,
      },
      {
        record: makeStudyRecord('study-2', 'SQLite WAL 事务', '写事务保持短小可防止长读锁阻塞 checkpoint'),
        urgency: 0.72,
      },
    ]
    const listDueStudyReviews = vi.fn(async () => dueQueue)
    const recordStudyReview = vi.fn(async (id: MemoryId) => ({ promotedToMastered: id === 'study-2' }))
    const listPendingSuggestions = vi.fn(async () => ({
      count: 2,
      previews: [
        { id: 'sg-1', text: '项目统一使用 pnpm run test 运行自动化检查' },
        { id: 'sg-2', text: '接口错误文案避免暴露内部模块代号' },
      ],
    }))
    const settlePendingSuggestions = vi.fn(async () => ({ committed: 1, drafts: 1, abstained: 0 }))
    const dismissPendingSuggestions = vi.fn(async () => ({ dismissed: 2 }))

    const overview = makeOverview()
    const useResource = vi.fn(() => ({ status: 'live' as const, value: overview }))

    render(
      <MemoryEntry
        t={t}
        useResource={useResource as never}
        view="owner"
        presentation="page"
        actionSessionId={'root-sess-1' as SessionId}
        listDueStudyReviews={listDueStudyReviews}
        recordStudyReview={recordStudyReview}
        listPendingSuggestions={listPendingSuggestions}
        settlePendingSuggestions={settlePendingSuggestions}
        dismissPendingSuggestions={dismissPendingSuggestions}
        review={async () => ({})}
        remember={async () => ({})}
        correct={async () => ({})}
        forget={async () => ({})}
        changeScope={async () => ({})}
        undo={async () => ({})}
        setCautious={async () => ({})}
      />,
    )

    // Switch to Memories tab (page defaults to 'current' when no companion persona is present)
    await waitFor(() => {
      expect(screen.getByText('今日待复习（2 项）')).toBeTruthy()
      expect(screen.getByText('新整理的记忆建议（2 条）')).toBeTruthy()
    })
    // Ensure zero developer jargon ("子代理提案" / "FSRS-6") leaks into UI text
    expect(document.body.textContent).not.toContain('子代理提案')
    expect(document.body.textContent).not.toContain('FSRS-6')
    expect(zh.pendingReasonSubagent).toBe('新整理的记忆建议')
    expect(en.pendingReasonSubagent).toBe('Suggested memory')

    // Start active-recall self-test modal
    fireEvent.click(screen.getByRole('button', { name: '开始自测' }))
    const dialog = await screen.findByRole('dialog', { name: '主动回忆自测' })
    expect(within(dialog).getByText('二分查找边界')).toBeTruthy()

    // Answer is masked by default inside the modal before clicking 「查看内容」
    expect(within(dialog).queryByText(/left <= right/u)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '查看内容' }))
    expect(within(dialog).getByText(/left <= right/u)).toBeTruthy()

    // Rate first item 「独立对」(3) -> auto advances to second item (re-masked)
    fireEvent.click(within(dialog).getByRole('button', { name: '独立对' }))
    await waitFor(() => {
      expect(recordStudyReview).toHaveBeenCalledWith('study-1', 3, expect.any(AbortSignal))
      expect(within(dialog).getByText('SQLite WAL 事务')).toBeTruthy()
    })
    expect(within(dialog).queryByText(/checkpoint/u)).toBeNull()

    // Reveal second item and rate 「秒会」(4) -> reaches encouraging completion state
    fireEvent.click(within(dialog).getByRole('button', { name: '查看内容' }))
    expect(within(dialog).getByText(/checkpoint/u)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '秒会' }))
    await waitFor(() => {
      expect(recordStudyReview).toHaveBeenCalledWith('study-2', 4, expect.any(AbortSignal))
      expect(within(dialog).getByText('今日复习全部完成')).toBeTruthy()
      expect(within(dialog).getByText('其中 1 项已晋升为熟练掌握')).toBeTruthy()
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '完成并关闭' }))

    // Adopt pending suggestions cleanly
    fireEvent.click(screen.getByRole('button', { name: '一键采纳' }))
    await waitFor(() => {
      expect(settlePendingSuggestions).toHaveBeenCalledWith('root-sess-1', expect.any(AbortSignal))
    })
  })

  it('surfaces due study reviews inside CompanionCapsuleDeck too', async () => {
    const dueQueue: MemoryDueStudyReviewItem[] = [
      { record: makeStudyRecord('cap-study-1', '事件循环微任务', '微任务队列在宏任务渲染前清空'), urgency: 0.9 },
    ]
    const recordStudyReview = vi.fn(async () => ({ promotedToMastered: false }))

    render(
      <CompanionCapsuleDeck
        t={t}
        sessionId={'cap-sess-1' as SessionId}
        runtime={{
          readCapsuleStatus: async () => ({ dueStudyReviewCount: 1 }),
          listDueStudyReviews: async () => dueQueue,
          recordStudyReview,
        }}
      />,
    )

    const pill = await screen.findByRole('button', { name: '今日待复习（1 项）' })
    fireEvent.click(pill)
    await waitFor(() => {
      expect(screen.getByText('事件循环微任务')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: '查看内容' }))
    fireEvent.click(screen.getByRole('button', { name: '忘了' }))
    await waitFor(() => {
      expect(recordStudyReview).toHaveBeenCalledWith('cap-sess-1', 'cap-study-1', 1, expect.any(AbortSignal))
      expect(screen.getByText('今日复习全部完成')).toBeTruthy()
    })
  })

  it('persists proactive budget settings without throwing when desktop pet remote is absent', async () => {
    const ctx = new Context()
    let persistedSettings: Record<string, unknown> = {}
    const applyLife = vi.fn(async (command: { kind: string; settings?: Record<string, unknown> }) => {
      if (command.kind === 'settings' && command.settings) {
        persistedSettings = { ...persistedSettings, ...command.settings }
      }
      return { ok: true, value: undefined }
    })
    const setVibePreset = vi.fn(async () => ({ ok: true, value: undefined }))
    ctx.provide('remote:avenloCompanion' as never, {
      applyLife,
      setVibePreset,
      lifeOverview: vi.fn(async () => ({ ok: true, value: { settings: persistedSettings } })),
      getLifeHeroSnapshot: vi.fn(async () => ({ ok: true, value: { vibePreset: 'quiet-companion' } })),
    } as never)

    const sig = new AbortController().signal
    // Must NOT throw when remote.avenloPet is unmounted!
    const written = await writeProactiveBudgetToRemotes(ctx, {
      enabled: false,
      vibePreset: 'quiet-companion',
      voiceEnabled: false,
      voiceHotkey: 'Ctrl+Alt+Space',
    }, sig)

    expect(written).toMatchObject({
      enabled: false,
      vibePreset: 'quiet-companion',
      voiceEnabled: false,
      voiceHotkey: 'Ctrl+Alt+Space',
    })
    expect(setVibePreset).toHaveBeenCalledWith('quiet-companion', sig)
    expect(applyLife).toHaveBeenCalledWith(
      {
        kind: 'settings',
        settings: {
          proactiveEnabled: false,
          proactiveVoiceEnabled: false,
          proactiveVoiceHotkey: 'Ctrl+Alt+Space',
        },
      },
      sig,
    )

    // Hydrates persisted values cleanly even after clearing localStorage mirror (companion life settings truth).
    window.localStorage.clear()
    const reloaded = await readProactiveBudgetFromRemotes(ctx, undefined, sig)
    expect(reloaded).toMatchObject({
      enabled: false,
      vibePreset: 'quiet-companion',
      voiceEnabled: false,
      voiceHotkey: 'Ctrl+Alt+Space',
    })

    await ctx.fiber.dispose()
  })

  it('sorts fallback briefing items by priority before slicing to 6 and classifies >24h todos as idle-gentle', async () => {
    const ctx = new Context()
    const now = Date.now()
    const todos = [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `undated-${String(index + 1)}`,
        text: `普通待办 ${String(index + 1)}`,
        done: false,
        dueAt: null,
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
      })),
      {
        id: 'future-far',
        text: '三天后的长期事项',
        done: false,
        dueAt: now + 72 * 60 * 60_000,
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      },
      {
        id: 'urgent-overdue',
        text: '已经逾期的关键任务',
        done: false,
        dueAt: now - 5 * 60_000,
        createdAt: now - 2_000,
        updatedAt: now - 2_000,
      },
    ]
    ctx.provide('remote:avenloPet' as never, {
      listTodos: vi.fn(async () => ({ ok: true, value: todos })),
      addTodo: vi.fn(async () => ({ ok: true, value: undefined })),
      updateTodo: vi.fn(async () => ({ ok: true, value: {} })),
      removeTodo: vi.fn(async () => ({ ok: true, value: 1 })),
    } as never)

    const items = await readDailyBriefingFromRemotes(ctx, undefined, new AbortController().signal)
    expect(items).toHaveLength(6)
    expect(items[0]).toMatchObject({ rawId: 'urgent-overdue', triggerCue: 'overdue', priority: 103 })
    expect(items[1]).toMatchObject({ rawId: 'future-far', triggerCue: 'idle-gentle', priority: 43 })
    expect(items[2]).toMatchObject({ triggerCue: 'idle-gentle', priority: 33 })
    await ctx.fiber.dispose()
  })

  it('guards StudyReviewModal setSubmitting(false) against aborted/stale rating promises across close/reopen and unmount', async () => {
    const dueItem: MemoryDueStudyReviewItem = {
      record: makeStudyRecord('study-abort-1', '二分查找', '二分查找边界：左闭右开区间的循环条件是 left < right'),
      urgency: 0.85,
    }
    const calls: { signal: AbortSignal; resolve: (res: { promotedToMastered?: boolean }) => void }[] = []
    const onRate = vi.fn((_id: MemoryId, _rating: 1 | 2 | 3 | 4, signal: AbortSignal) => (
      new Promise<{ promotedToMastered?: boolean }>((resolve) => {
        calls.push({ signal, resolve })
      })
    ))
    const onCompleted = vi.fn()
    const onClose = vi.fn()

    const view = render(
      <StudyReviewModal
        open
        t={t}
        items={[dueItem]}
        onRate={onRate}
        onClose={onClose}
        onCompleted={onCompleted}
      />,
    )

    // 1. Start rating #1, close & reopen modal, then start rating #2 before #1 settles.
    fireEvent.click(screen.getByRole('button', { name: zh.studyReviewRevealBtn }))
    fireEvent.click(screen.getByRole('button', { name: zh.studyReviewRateGood }))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.signal.aborted).toBe(false)

    view.rerender(
      <StudyReviewModal open={false} t={t} items={[dueItem]} onRate={onRate} onClose={onClose} onCompleted={onCompleted} />,
    )
    expect(calls[0]!.signal.aborted).toBe(true)

    view.rerender(
      <StudyReviewModal open t={t} items={[dueItem]} onRate={onRate} onClose={onClose} onCompleted={onCompleted} />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.studyReviewRevealBtn }))
    fireEvent.click(screen.getByRole('button', { name: zh.studyReviewRateGood }))
    expect(calls).toHaveLength(2)
    expect(calls[1]!.signal.aborted).toBe(false)

    // Settling aborted rating #1 must NOT prematurely clear submitting for active rating #2
    await act(async () => { calls[0]!.resolve({ promotedToMastered: false }); await Promise.resolve() })
    expect(screen.getByRole('button', { name: zh.studyReviewRateGood })).toHaveProperty('disabled', true)
    expect(onCompleted).not.toHaveBeenCalled()

    // 2. Unmounting while rating #2 is in flight aborts #2 and settles silently without calling onCompleted
    view.unmount()
    expect(calls[1]!.signal.aborted).toBe(true)
    await act(async () => { calls[1]!.resolve({ promotedToMastered: true }); await Promise.resolve() })
    expect(onCompleted).not.toHaveBeenCalled()
  })
})
