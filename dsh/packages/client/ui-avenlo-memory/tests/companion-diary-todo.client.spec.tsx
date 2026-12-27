// @vitest-environment jsdom
/** Tests for Phase 2 diary visibility, honest scheduler telemetry, default Life tab, save hygiene, and real-time todo/promise sync. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  CompanionLifeSchedulerReason,
  CompanionLifeSchedulerStatus,
  CompanionSnapshot,
  LifeCommand,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { CompanionLatestDiaryCard, type CompanionHeroSnapshotWithDiary } from '../src/client/CompanionLatestDiaryCard.tsx'
import { CompanionLifeHero } from '../src/client/CompanionLifeHero.tsx'
import { CompanionLifestyle } from '../src/client/CompanionLifestyle.tsx'
import { CompanionPromises } from '../src/client/CompanionPromises.tsx'
import { LifestylePanels } from '../src/client/LifestylePanels.tsx'
import { PersonalTodos, sortPendingTodos } from '../src/client/PersonalTodos.tsx'
import {
  SCHEDULER_REASON_KEYS,
  companionDiaryEn,
  companionDiaryZh,
  formatSchedulerNextWakeup,
  truncateSurrogateSafe,
} from '../src/client/companion-diary-locales.ts'
import { lifeEn, lifeZh } from '../src/client/lifestyle-locales.ts'
import { en, type MemoryKey, type NS, zh } from '../src/client/locales.ts'
import type { CompanionRelationshipMilestone, PersonalTodo } from '../src/client/types.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'

const zhMessages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const tZh: TranslateNS<typeof NS> = (key, params) => {
  let out: string = zhMessages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

const enMessages: Readonly<Record<string, string>> = { ...en }
const tEn: TranslateNS<typeof NS> = (key, params) => {
  let out: string = enMessages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

function makeHeroSnapshot(overrides?: Partial<CompanionHeroSnapshotWithDiary>): CompanionHeroSnapshotWithDiary {
  return {
    name: '大肥鱼',
    silent: false,
    moodLabel: '平静',
    vitals: { hunger: 0.2, thirst: 0.25, sleepiness: 0.15, label: '舒服' },
    ambientNow: {
      simulated: true,
      activity: '书桌旁听雨',
      location: '窗边小窝',
      start: '20:00',
      end: '22:00',
      resting: 'awake',
      duePromises: [],
      timeline: [
        { title: '书桌旁听雨', start: '20:00', end: '22:00', kind: 'plan', active: true },
      ],
      summary: '正捧着热茶陪你写代码',
    },
    relationship: {
      stageId: 'partner',
      stageLabel: '并肩搭子',
      toneHint: '自然熟稔',
      score: 120,
      progressPercent: 55,
      companionDays: 14,
      promisesKept: 3,
      milestones: [],
    },
    autoScheduleEnabled: true,
    diaryHour: 23,
    vibePreset: 'normal-buddy',
    diaryCount: 3,
    latestDiary: {
      id: 'diary-latest',
      date: '2026-12-23',
      moodLabel: '开心',
      snippet: '今天把日记展示和待办同步一口气理顺了，晚上泡了杯热乌龙。',
      createdAt: Date.parse('2026-12-23T22:45:00'),
    },
    lifeSchedulerStatus: {
      autoEnabled: true,
      lastRunAt: Date.parse('2026-12-23T23:00:00'),
      lastDiaryDate: '2026-12-23',
      lastDreamDate: '2026-12-23',
      lastSkipReason: 'already_ran_today',
      lastError: null,
      nextWakeupAt: new Date(2026, 11, 24, 23, 0, 0).getTime(),
    },
    ...overrides,
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 23, 20, 30, 0))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('P0 CompanionLatestDiaryCard, honest scheduler status, and moodReason', () => {
  it('opens diary and schedule on demand, preserving counts, mood, scheduler status and exact routing', async () => {
    const onOpenLifestyleTab = vi.fn()
    const generateSilently = vi.fn(async () => {})
    const current: CompanionSnapshot = {
      persona: {
        name: '大肥鱼',
        description: '书桌搭子',
        style: {
          length: 'normal',
          sass: 1,
          playfulness: 50,
          proactivity: 50,
          cute: 0,
          action: 0,
          swearLevel: 'off',
          swearWords: [],
          filler: true,
          selfMock: false,
          custom: '',
        },
      },
      silent: false,
      proactivity: 50,
      growthEnabled: true,
      growthPolicy: '',
      growth: [],
      mood: {
        simulated: true,
        label: '开心',
        reason: '刚才一起解决了一个陈年 bug',
        current: { energy: 0.8, warmth: 0.75, calm: 0.7 },
        updatedAt: Date.now(),
        lastSource: null,
      },
    }

    const view = render(
      <CompanionLifeHero
        t={tZh}
        current={current}
        initialSnapshot={makeHeroSnapshot()}
        onOpenLifestyleTab={onOpenLifestyleTab}
        actions={{
          generateSilently,
          configureAutoSchedule: vi.fn(async (enabled: boolean, sessionId: string | null) => ({
            autoScheduleEnabled: enabled,
            autoScheduleSessionId: sessionId,
          })),
        }}
      />,
    )

    expect(screen.queryByRole('region', { name: companionDiaryZh.latestDiaryHeading })).toBeNull()
    expect(screen.queryByText(/今天把日记展示和待办同步一口气理顺了/)).toBeNull()
    expect(screen.getByRole('button', { name: zh.heroRhythmHeading }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: zh.heroDiaryLabel }))
    const diaryCard = screen.getByRole('region', { name: companionDiaryZh.latestDiaryHeading })
    expect(diaryCard.getAttribute('data-avenlo-latest-diary')).toBe('populated')
    expect(within(diaryCard).getByText('共 3 篇')).toBeTruthy()
    expect(within(diaryCard).getByText('2026-12-23')).toBeTruthy()
    expect(within(diaryCard).getByText('开心')).toBeTruthy()
    expect(within(diaryCard).getByText(/今天把日记展示和待办同步一口气理顺了/)).toBeTruthy()
    expect(within(diaryCard).queryByText(companionDiaryZh.schedulerReasonAlreadyRanToday)).toBeNull()
    expect(within(diaryCard).queryByText('上次日记 2026-12-23')).toBeNull()
    expect(within(diaryCard).getAllByText(/2026-12-23/u)).toHaveLength(1)
    expect(within(diaryCard).getByText('下次计划 明日 23:00')).toBeTruthy()

    // moodReason is surfaced subtly under status line
    expect(view.container.querySelector('[data-avenlo-mood-reason]')?.textContent).toBe('刚才一起解决了一个陈年 bug')

    // "阅读全部日记" routes directly to 'life'
    fireEvent.click(within(diaryCard).getByRole('button', { name: companionDiaryZh.latestDiaryReadAll }))
    expect(onOpenLifestyleTab).toHaveBeenLastCalledWith('life')

    // Quick diary done link routes to 'life', quick plan done link routes to 'schedule'
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.heroWriteDiaryBtn })) })
    fireEvent.click(screen.getByRole('button', { name: zh.viewDiary }))
    expect(onOpenLifestyleTab).toHaveBeenLastCalledWith('life')

    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
    expect(screen.queryByRole('region', { name: companionDiaryZh.latestDiaryHeading })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.lifeReplanToday })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.heroPlanTodayBtn })).toBeNull()

    // Rhythm strip "完整日程" routes directly to 'schedule'
    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmOpenSchedule }))
    expect(onOpenLifestyleTab).toHaveBeenLastCalledWith('schedule')

    // Preferences disclosure also displays honest scheduler status next to auto-diary Switch
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    expect(view.container.querySelectorAll('[data-avenlo-scheduler-status]')).toHaveLength(1)
    expect(screen.getByText(companionDiaryZh.schedulerReasonAlreadyRanToday)).toBeTruthy()
    expect(document.querySelectorAll('span[aria-label]')).toHaveLength(0)
  })

  it('shows warm empty diary card with quick-write CTA when diaryCount is 0 and avoids flashing fake false on auto-diary Switch while hydrating', async () => {
    let resolveSnapshot!: (snap: CompanionHeroSnapshotWithDiary) => void
    const getLifeHeroSnapshot = vi.fn(() => new Promise<CompanionHeroSnapshotWithDiary>((resolve) => {
      resolveSnapshot = resolve
    }))
    const generateSilently = vi.fn(async () => {})
    const configureAutoSchedule = vi.fn(async (enabled: boolean, sessionId: string | null) => ({
      autoScheduleEnabled: enabled,
      autoScheduleSessionId: sessionId,
    }))

    const view = render(
      <CompanionLifeHero
        t={tZh}
        actions={{
          getLifeHeroSnapshot,
          generateSilently,
          configureAutoSchedule,
        }}
      />,
    )

    // Before snapshot arrives: no fake empty diary card and auto-diary switch is disabled/neutral
    expect(screen.queryByRole('region', { name: companionDiaryZh.latestDiaryHeading })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const autoSwitch = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(autoSwitch).toHaveProperty('disabled', true)
    expect(view.container.querySelector('[data-hydrating="true"]')).toBeTruthy()
    expect(screen.getByText(companionDiaryZh.schedulerSyncing)).toBeTruthy()

    // Snapshot resolves with 0 diaries and autoScheduleEnabled = true
    await act(async () => {
      resolveSnapshot(makeHeroSnapshot({
        diaryCount: 0,
        latestDiary: undefined,
        autoScheduleEnabled: true,
        lifeSchedulerStatus: {
          autoEnabled: true,
          lastRunAt: null,
          lastDiaryDate: null,
          lastDreamDate: null,
          lastSkipReason: 'model_error',
          lastError: 'Gateway timeout while generating nightly diary 🚀'.repeat(3),
          nextWakeupAt: new Date(2026, 11, 23, 23, 0, 0).getTime(),
        },
      }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(autoSwitch).toHaveProperty('disabled', false)
    })
    expect(autoSwitch.getAttribute('aria-checked')).toBe('true')
    expect(view.container.querySelector('[data-hydrating="true"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.heroDiaryLabel }))
    const diaryCard = screen.getByRole('region', { name: companionDiaryZh.latestDiaryHeading })
    expect(diaryCard.getAttribute('data-avenlo-latest-diary')).toBe('empty')
    expect(within(diaryCard).getByText(companionDiaryZh.latestDiaryEmptyTitle)).toBeTruthy()
    expect(within(diaryCard).getByText(companionDiaryZh.schedulerReasonModelError)).toBeTruthy()
    expect(within(diaryCard).getByText('下次计划 23:00')).toBeTruthy()
    expect(within(diaryCard).getByText(/Gateway timeout/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(within(diaryCard).getByRole('button', { name: companionDiaryZh.latestDiaryWriteFirst }))
    })
    expect(generateSilently).toHaveBeenCalledWith('diary', '2026-12-23', expect.any(AbortSignal))
  })

  it('unlocks auto-diary Switch when initial getLifeHeroSnapshot rejects, is absent, or races with a failed early op (#112)', async () => {
    // Path A-1: initial getLifeHeroSnapshot rejects -> Switch must NOT stay permanently locked
    let rejectInitial!: (err: Error) => void
    const failingSnapshot = vi.fn(() => new Promise<CompanionHeroSnapshotWithDiary>((_resolve, reject) => {
      rejectInitial = reject
    }))
    const configureAutoSchedule = vi.fn(async (enabled: boolean, sessionId: string | null) => ({
      autoScheduleEnabled: enabled,
      autoScheduleSessionId: sessionId,
    }))
    const viewA = render(
      <CompanionLifeHero
        t={tZh}
        actions={{
          getLifeHeroSnapshot: failingSnapshot,
          configureAutoSchedule,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const switchA = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(switchA).toHaveProperty('disabled', true)
    expect(viewA.container.querySelector('[data-hydrating="true"]')).toBeTruthy()

    await act(async () => {
      rejectInitial(new Error('cold start timeout'))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(switchA).toHaveProperty('disabled', false)
    })
    expect(viewA.container.querySelector('[data-hydrating="true"]')).toBeNull()
    // Omitted autoScheduleEnabled defaults to true when scheduler is available, so clicking toggles it off.
    expect(switchA.getAttribute('aria-checked')).toBe('true')
    await act(async () => { fireEvent.click(switchA) })
    expect(configureAutoSchedule).toHaveBeenCalledWith(false, null, expect.any(AbortSignal))
    viewA.unmount()

    // Path A-2: older Host omits getLifeHeroSnapshot -> Switch is immediately interactive and defaults on
    const viewAbsent = render(
      <CompanionLifeHero
        t={tZh}
        actions={{ configureAutoSchedule }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const absentSwitch = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(absentSwitch).toHaveProperty('disabled', false)
    expect(absentSwitch.getAttribute('aria-checked')).toBe('true')
    expect(viewAbsent.container.querySelector('[data-hydrating="true"]')).toBeNull()
    viewAbsent.unmount()

    // Path A-3: explicit autoScheduleEnabled=false stays false; unavailable scheduler stays disabled/false
    const viewExplicitOff = render(
      <CompanionLifeHero
        t={tZh}
        initialSnapshot={makeHeroSnapshot({ autoScheduleEnabled: false })}
        actions={{ configureAutoSchedule }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    expect(screen.getByRole('switch', { name: zh.heroAutoDreamToggle }).getAttribute('aria-checked')).toBe('false')
    viewExplicitOff.unmount()

    const viewUnavailable = render(<CompanionLifeHero t={tZh} />)
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const unavailableSwitch = screen.getByRole('switch', { name: zh.heroAutoDreamUnavailableTitle })
    expect(unavailableSwitch).toHaveProperty('disabled', true)
    expect(unavailableSwitch.getAttribute('aria-checked')).toBe('false')
    viewUnavailable.unmount()

    // Path B: early quick action rejects while initial getLifeHeroSnapshot is still in flight
    let resolveRaceSnapshot!: (snap: CompanionHeroSnapshotWithDiary) => void
    const raceSnapshot = vi.fn(() => new Promise<CompanionHeroSnapshotWithDiary>((resolve) => {
      resolveRaceSnapshot = resolve
    }))
    const actBody = vi.fn(async () => { throw new Error('early op failed') })
    const viewB = render(
      <CompanionLifeHero
        t={tZh}
        actions={{
          getLifeHeroSnapshot: raceSnapshot,
          actBody,
          configureAutoSchedule,
        }}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifeComfort }))
    })
    expect(screen.getByRole('alert').textContent).toContain('early op failed')

    await act(async () => {
      resolveRaceSnapshot(makeHeroSnapshot({ autoScheduleEnabled: true }))
      await Promise.resolve()
    })
    fireEvent.click(screen.getByRole('button', { name: zh.heroDiaryLabel }))
    await waitFor(() => {
      expect(screen.getByRole('region', { name: companionDiaryZh.latestDiaryHeading })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const switchB = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(switchB).toHaveProperty('disabled', false)
    expect(switchB.getAttribute('aria-checked')).toBe('true')
    viewB.unmount()
  })

  it('covers all 10 scheduler skip reasons, zh/en parity, English rendering, and surrogate-safe truncation', () => {
    const reasons: readonly CompanionLifeSchedulerReason[] = [
      'disabled', 'startup_grace', 'silent_mode', 'dnd', 'l0_focus',
      'budget_exhausted', 'model_error', 'no_idle_session', 'already_ran_today', 'completed',
    ]
    for (const reason of reasons) {
      const key = SCHEDULER_REASON_KEYS[reason]
      expect(companionDiaryZh[key].length).toBeGreaterThan(0)
      expect(companionDiaryEn[key].length).toBeGreaterThan(0)
    }
    expect(Object.keys(companionDiaryZh).sort()).toEqual(Object.keys(companionDiaryEn).sort())
    expect('latestDiaryEmptyHint' in companionDiaryZh).toBe(false)
    expect('latestDiaryEmptyHint' in companionDiaryEn).toBe(false)
    expect(Object.keys(lifeZh).sort()).toEqual(Object.keys(lifeEn).sort())
    for (const text of [...Object.values(companionDiaryEn), ...Object.values(lifeEn)]) {
      expect(text).not.toContain('—')
    }

    // Surrogate pair safe truncation never produces unpaired surrogates
    const emojiInput = '🌟'.repeat(10)
    const truncated = truncateSurrogateSafe(emojiInput, 5)
    expect(Array.from(truncated)).toHaveLength(5)
    expect(truncated.endsWith('…')).toBe(true)

    expect(formatSchedulerNextWakeup(new Date(2026, 11, 23, 23, 0, 0).getTime(), 'zh')).toBe('23:00')
    expect(formatSchedulerNextWakeup(new Date(2026, 11, 24, 23, 0, 0).getTime(), 'en')).toBe('Tomorrow 23:00')

    const status: CompanionLifeSchedulerStatus = {
      autoEnabled: false,
      lastRunAt: null,
      lastDiaryDate: '2026-12-20',
      lastDreamDate: null,
      lastSkipReason: 'disabled',
      lastError: null,
      nextWakeupAt: null,
    }
    render(
      <CompanionLatestDiaryCard
        locale="en"
        snapshotLoaded
        diaryCount={1}
        latestDiary={{
          id: 'd-en',
          date: '2026-12-21',
          moodLabel: 'calm',
          snippet: 'Quiet evening debugging session.',
          createdAt: 1,
        }}
        schedulerStatus={status}
        canGenerate={false}
        generatingDiary={false}
        busy={false}
        onOpenLife={vi.fn()}
      />,
    )
    expect(screen.getByText('1 entry')).toBeTruthy()
    expect(screen.getByText(companionDiaryEn.latestDiaryReadAll)).toBeTruthy()
    expect(screen.getByText(companionDiaryEn.schedulerReasonDisabled)).toBeTruthy()
    expect(screen.getByText('2026-12-21')).toBeTruthy()
    expect(screen.getByText('Last diary 2026-12-20')).toBeTruthy()
    expect(tEn('close')).toBe('Close')
  })
})

describe('P0/P1 CompanionLifestyle default Life tab, milestones forwarding, decoupled late prompt, and unified save UX', () => {
  it('defaults to Diary tab, forwards all 6 backend milestones, and shows late-night diary prompt even without watchAmbient', async () => {
    vi.setSystemTime(new Date(2026, 11, 23, 22, 15, 0))
    const fixture = lifestyleFixture()
    fixture.life.diary = [
      { id: 'd-older', date: '2026-12-21', text: '前天散步', moodLabel: '平静', source: 'manual', createdAt: 10 },
      { id: 'd-newer', date: '2026-12-22', text: '昨天整理了书架', moodLabel: '开心', source: 'companion-role', createdAt: 20 },
    ]
    const sixMilestones: readonly CompanionRelationshipMilestone[] = Array.from({ length: 6 }, (_, index) => ({
      id: `m-${String(index + 1)}`,
      title: `后端里程碑 ${String(index + 1)}`,
      detail: `详情 ${String(index + 1)}`,
      achieved: index < 4,
    }))
    const generateSilently = vi.fn(async () => {})

    render(
      <CompanionLifestyle
        t={tZh}
        useResource={(() => ({ status: 'live', value: fixture, failure: undefined })) as never}
        milestones={sixMilestones}
        companionActions={{
          savePersona: vi.fn(),
          setGrowthEnabled: vi.fn(),
          addGrowth: vi.fn(),
          editGrowth: vi.fn(),
          removeGrowth: vi.fn(),
          generateSilently,
        }}
      />,
    )

    // Defaults straight to 'life' (日记 · 复盘), showing newest diary #1 at the top
    expect(screen.getByRole('tablist', { name: zh.lifeSubNavigation })).toBeTruthy()
    expect(screen.getByRole('tab', { name: zh.lifeDiaryReview }).getAttribute('aria-selected')).toBe('true')
    const list = screen.getByRole('list', { name: zh.lifeJournalDiariesSection })
    const articles = within(list).getAllByRole('article')
    expect(articles[0]?.textContent).toContain('昨天整理了书架')
    expect(articles[1]?.textContent).toContain('前天散步')

    // Exact 6 backend milestones are rendered (4 / 6) instead of 5 locally derived ones
    const milestonesCard = screen.getByRole('region', { name: zh.lifeMilestonesTitle })
    expect(within(milestonesCard).getByText('4 / 6')).toBeTruthy()
    expect(within(milestonesCard).getByText('后端里程碑 6')).toBeTruthy()

    // On the default 'life' tab, avoid duplicating the nearby '写日记或复盘' CTA;
    // late prompt surfaces on non-diary tabs even without ambient callbacks.
    expect(screen.queryByRole('button', { name: zh.lifeLateGenerateDiary })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
    const lateBtn = screen.getByRole('button', { name: zh.lifeLateGenerateDiary })
    await act(async () => { fireEvent.click(lateBtn) })
    expect(generateSilently).toHaveBeenCalledWith('diary', '2026-12-23', expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))

    // Quick diary date/keyword filter narrows and clears cleanly
    fireEvent.click(screen.getByRole('button', { name: companionDiaryZh.diaryFilterLabel }))
    const filterInput = screen.getByRole('searchbox', { name: companionDiaryZh.diaryFilterLabel })
    fireEvent.change(filterInput, { target: { value: '2026-12-21' } })
    expect(within(screen.getByRole('list', { name: zh.lifeJournalDiariesSection })).getAllByRole('article')).toHaveLength(1)
    expect(screen.getByText('显示 1 / 共 2 篇')).toBeTruthy()
    fireEvent.change(filterInput, { target: { value: '不存在的关键词' } })
    expect(screen.getByText(companionDiaryZh.diaryFilterEmpty)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: companionDiaryZh.diaryFilterClear }))
    expect(within(screen.getByRole('list', { name: zh.lifeJournalDiariesSection })).getAllByRole('article')).toHaveLength(2)
  })

  it('unifies Save + Discard in LifePane and SchedulePane and separates manual-off from missing scheduler copy', async () => {
    const fixture = lifestyleFixture()
    fixture.life.settings.autoScheduleEnabled = false
    const onLife = vi.fn(async (_command: LifeCommand, _signal: AbortSignal) => {})
    const onConfigureAutoSchedule = vi.fn(async () => {})
    const baseProps = {
      life: fixture.life,
      body: fixture.body,
      loading: false,
      t: (key: keyof typeof lifeZh) => lifeZh[key],
      ready: true,
      canGenerate: false,
      onLife,
      onConfigureAutoSchedule,
      onBody: vi.fn(async () => {}),
      onBodyAction: vi.fn(async () => {}),
      onRefresh: vi.fn(),
    }

    const view = render(<LifestylePanels {...baseProps} tab="life" />)
    const settingsCard = screen.getByRole('region', { name: lifeZh.lifeSettingsTitle })
    // User turned off auto-schedule while scheduler exists -> honest paused hint, NOT no-scheduler hint
    expect(within(settingsCard).getByText(lifeZh.lifeAutoSchedulePausedHint)).toBeTruthy()
    expect(within(settingsCard).queryByText(lifeZh.lifeNoSchedulerHint)).toBeNull()
    // Single unified Save button (no split lifeAutoScheduleSave)
    expect(within(settingsCard).queryByRole('button', { name: lifeZh.lifeAutoScheduleSave })).toBeNull()

    // Edit both diaryHour and auto-schedule checkbox -> Discard resets both to committed baseline
    const committedDiaryHour = String(fixture.life.settings.diaryHour)
    fireEvent.change(within(settingsCard).getByRole('spinbutton', { name: lifeZh.lifeDiaryHour }), { target: { value: '21' } })
    fireEvent.click(within(settingsCard).getByLabelText(lifeZh.lifeAutoScheduleEnabled))
    expect(within(settingsCard).getByRole('img', { name: lifeZh.lifeUnsavedChanges })).toBeTruthy()
    fireEvent.click(within(settingsCard).getByRole('button', { name: lifeZh.lifeDiscardChanges }))
    expect(within(settingsCard).getByRole<HTMLInputElement>('spinbutton', { name: lifeZh.lifeDiaryHour }).value).toBe(committedDiaryHour)
    expect(within(settingsCard).getByLabelText(lifeZh.lifeAutoScheduleEnabled)).toHaveProperty('checked', false)

    // Edit both and click ONE Save button -> persists both onLife settings and onConfigureAutoSchedule
    fireEvent.change(within(settingsCard).getByRole('spinbutton', { name: lifeZh.lifeDiaryHour }), { target: { value: '20' } })
    fireEvent.click(within(settingsCard).getByLabelText(lifeZh.lifeAutoScheduleEnabled))
    await act(async () => {
      fireEvent.click(within(settingsCard).getByRole('button', { name: lifeZh.lifeSaveSettings }))
    })
    expect(onLife).toHaveBeenCalledWith({ kind: 'settings', settings: { diaryHour: 20 } }, expect.any(AbortSignal))
    expect(onConfigureAutoSchedule).toHaveBeenCalledWith(true, null, expect.any(AbortSignal))

    // SchedulePane also unifies settings + routine into ONE Save button and shows honest paused hint
    view.rerender(<LifestylePanels {...baseProps} tab="schedule" />)
    const routineCard = screen.getByRole('region', { name: '作息时间' })
    expect(within(routineCard).getByText(lifeZh.lifeAutoSchedulePausedHint)).toBeTruthy()
    expect(within(routineCard).queryByRole('button', { name: lifeZh.lifeSaveScheduleSettings })).toBeNull()

    fireEvent.change(within(routineCard).getByRole('spinbutton', { name: lifeZh.lifeDayplanHour }), { target: { value: '21' } })
    fireEvent.change(within(routineCard).getByRole('spinbutton', { name: lifeZh.lifeWakeHour }), { target: { value: '7' } })
    await act(async () => {
      fireEvent.click(within(routineCard).getByRole('button', { name: lifeZh.lifeSaveSchedule }))
    })
    expect(onLife).toHaveBeenCalledWith({ kind: 'settings', settings: { dayplanHour: 21 } }, expect.any(AbortSignal))
    expect(onLife).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'schedule', wakeHour: 7 }),
      expect.any(AbortSignal),
    )
  })
})

describe('P1 PersonalTodos & CompanionPromises real-time sync and overdue priority', () => {
  it('sorts pending todos by overdue > due today > future > undated, shows overdue badge, and syncs via subscribeChanges even while typing in quick-add', async () => {
    vi.useFakeTimers()
    const now = new Date(2026, 11, 23, 14, 0, 0).getTime()
    vi.setSystemTime(now)
    try {
      const initial: PersonalTodo[] = [
        { id: 'undated', text: '无截止日期任务', dueAt: null, done: false, updatedAt: 1 },
        { id: 'future', text: '明天交报告', dueAt: new Date(2026, 11, 24, 10, 0, 0).getTime(), done: false, updatedAt: 2 },
        { id: 'today', text: '今晚八点复盘', dueAt: new Date(2026, 11, 23, 20, 0, 0).getTime(), done: false, updatedAt: 3 },
        { id: 'overdue-recent', text: '一小时前逾期', dueAt: now - 3_600_000, done: false, updatedAt: 4 },
        { id: 'overdue-oldest', text: '两天前最老逾期', dueAt: now - 2 * 86_400_000, done: false, updatedAt: 5 },
      ]
      expect(sortPendingTodos(initial, now).map(item => item.id)).toEqual([
        'overdue-oldest',
        'overdue-recent',
        'today',
        'future',
        'undated',
      ])

      let rows: PersonalTodo[] = [...initial]
      let notifyChange: (() => void) | undefined
      const list = vi.fn(async () => rows.map(item => ({ ...item })))
      render(
        <PersonalTodos
          active
          t={(key: MemoryKey) => zh[key]}
          actions={{
            available: () => true,
            list,
            add: vi.fn(async () => {}),
            update: vi.fn(async () => {}),
            remove: vi.fn(async () => {}),
          }}
          subscribeChanges={(refresh) => { notifyChange = refresh }}
        />,
      )

      await act(async () => { await Promise.resolve() })
      const pendingGroup = screen.getByRole('region', { name: zh.lifePending })
      const orderedTexts = Array.from(pendingGroup.querySelectorAll('li')).map(li => li.textContent ?? '')
      expect(orderedTexts[0]).toContain('两天前最老逾期')
      expect(orderedTexts[1]).toContain('一小时前逾期')
      expect(orderedTexts[2]).toContain('今晚八点复盘')
      expect(orderedTexts[3]).toContain('明天交报告')
      expect(orderedTexts[4]).toContain('无截止日期任务')
      expect(within(pendingGroup).getByText('2 项已逾期')).toBeTruthy()
      expect(pendingGroup.querySelectorAll('li[data-overdue="true"]')).toHaveLength(2)

      // Typing into quick-add input MUST NOT freeze subscribeChanges or polling reloads!
      const quickInput = screen.getByLabelText(zh.todoText) as HTMLInputElement
      fireEvent.change(quickInput, { target: { value: '正在打一半的新待办' } })
      rows = [...rows, { id: 'from-chat', text: '对话刚加的待办', dueAt: null, done: false, updatedAt: 6 }]
      act(() => { notifyChange?.() })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(within(pendingGroup).getByText('对话刚加的待办')).toBeTruthy()
      expect(quickInput.value).toBe('正在打一半的新待办')

      // Active editing draft is also preserved while background sync updates list
      fireEvent.click(within(pendingGroup.querySelectorAll('li')[0]!).getByRole('button', { name: zh.todoEdit }))
      fireEvent.change(quickInput, { target: { value: '编辑中的草稿文本' } })
      rows = [...rows, { id: 'from-voice', text: '语音刚加的待办', dueAt: null, done: false, updatedAt: 7 }]
      act(() => { notifyChange?.() })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(within(pendingGroup).getByText('语音刚加的待办')).toBeTruthy()
      expect(quickInput.value).toBe('编辑中的草稿文本')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reloads CompanionPromises via subscribeChanges, highlights overdue promises, notifies onPromisesChanged, and exposes Manage in Life link', async () => {
    vi.useFakeTimers()
    const now = new Date(2026, 11, 23, 14, 0, 0).getTime()
    vi.setSystemTime(now)
    try {
      const addresses: string[] = []
      let currentPromises: Array<ReturnType<typeof lifestyleFixture>['life']['promises'][number]> = [
        {
          id: 'p-future',
          text: '下周一起看纪录片',
          dueAt: now + 5 * 86_400_000,
          status: 'pending' as const,
          source: 'user',
          conversation: 'c1',
          createdAt: 1,
          doneAt: 0,
          remindedAt: 0,
        },
        {
          id: 'p-overdue',
          text: '昨晚一起复盘错题',
          dueAt: now - 18 * 3_600_000,
          status: 'pending' as const,
          source: 'user',
          conversation: 'c1',
          createdAt: 2,
          doneAt: 0,
          remindedAt: 0,
        },
      ]
      let notifyChange: (() => void) | undefined
      const onPromisesChanged = vi.fn()
      const onManagePromises = vi.fn()
      const applyLife = vi.fn(async () => {})
      const useResource = ((address: string) => {
        addresses.push(address)
        const base = lifestyleFixture()
        base.life.promises = currentPromises
        return { status: 'live', value: base, failure: undefined }
      }) as never

      render(
        <CompanionPromises
          active
          t={tZh}
          useResource={useResource}
          subscribeChanges={(refresh) => { notifyChange = refresh }}
          onPromisesChanged={onPromisesChanged}
          onManagePromises={onManagePromises}
          companionActions={{
            savePersona: vi.fn(),
            setGrowthEnabled: vi.fn(),
            addGrowth: vi.fn(),
            editGrowth: vi.fn(),
            removeGrowth: vi.fn(),
            applyLife,
          }}
        />,
      )

      const card = screen.getByRole('region', { name: zh.companionPromisesHeading })
      const rows = Array.from(card.querySelectorAll('li'))
      expect(rows[0]?.textContent).toContain('昨晚一起复盘错题')
      expect(rows[0]?.getAttribute('data-overdue')).toBe('true')
      expect(within(card).getByText('1 项已逾期')).toBeTruthy()
      expect(within(rows[0]!).getByText(/已逾期/)).toBeTruthy()
      // P0-5: fill-free semantic readouts and plain tabular count, zero pill <Tag data-tone> badge soup
      expect(card.querySelectorAll('[data-tone]')).toHaveLength(0)
      expect(card.querySelector('[data-avenlo-promise-pending-count]')?.textContent).toContain('2')

      // Manage in Life link
      fireEvent.click(within(card).getByRole('button', { name: companionDiaryZh.promiseManageInLife }))
      expect(onManagePromises).toHaveBeenCalledTimes(1)

      // subscribeChanges reloads live resource with incremented revision
      currentPromises = [
        ...currentPromises,
        {
          id: 'p-live',
          text: '语音通话刚约定的打卡',
          dueAt: 0,
          status: 'pending' as const,
          source: 'voice',
          conversation: 'c1',
          createdAt: 3,
          doneAt: 0,
          remindedAt: 0,
        },
      ]
      act(() => { notifyChange?.() })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(addresses.at(-1)?.endsWith('/1')).toBe(true)
      expect(within(card).getByText('语音通话刚约定的打卡')).toBeTruthy()

      // Marking done calls applyLife, fires onPromisesChanged, and shows warm celebratory toast (still zero data-tone pills)
      await act(async () => {
        fireEvent.click(within(card.querySelectorAll('li')[0]!).getByRole('button', { name: zh.lifeMarkDone }))
      })
      expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-status', id: 'p-overdue', status: 'done' }, expect.any(AbortSignal))
      expect(onPromisesChanged).toHaveBeenCalledTimes(1)
      const celebration = within(card).getByRole('status')
      expect(celebration.textContent).toContain(companionDiaryZh.promiseKeptFeedback)
      expect(card.querySelectorAll('[data-tone]')).toHaveLength(0)

      // Toast auto-dismisses cleanly after timeout
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_600)
      })
      expect(within(card).queryByRole('status')).toBeNull()

      // Settled promises render in their own section with an undo button that restores pending status
      currentPromises = [
        {
          id: 'p-done-undo',
          text: '已完成可撤销的约定',
          dueAt: 0,
          status: 'done' as const,
          source: 'user',
          conversation: 'c1',
          createdAt: 4,
          doneAt: 5,
          remindedAt: 0,
        },
      ]
      act(() => { notifyChange?.() })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      const settledGroup = card.querySelector('[data-promise-group="settled"]') as HTMLElement
      expect(settledGroup).toBeTruthy()
      await act(async () => {
        fireEvent.click(within(settledGroup).getByRole('button', { name: zh.lifeUndoPromiseDone }))
      })
      expect(applyLife).toHaveBeenLastCalledWith({ kind: 'promise-status', id: 'p-done-undo', status: 'pending' }, expect.any(AbortSignal))
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips memory-only subscribeChanges in CompanionPromises, requires 2-step delete, and renders retry on failed load', async () => {
    vi.useFakeTimers()
    try {
      const addresses: string[] = []
      let notifyChange: ((scope?: 'memory' | 'companion') => void) | undefined
      let shouldFail = false
      const onPromisesChanged = vi.fn()
      const applyLife = vi.fn(async () => {})
      const useResource = ((address: string) => {
        addresses.push(address)
        if (shouldFail) {
          return { status: 'failed', value: undefined, failure: new Error('companion offline') }
        }
        const base = lifestyleFixture()
        base.life.promises = [{
          id: 'p-del',
          text: '待确认删除的约定',
          dueAt: 0,
          status: 'pending' as const,
          source: 'user',
          conversation: 'c1',
          createdAt: 1,
          doneAt: 0,
          remindedAt: 0,
        }]
        return { status: 'live', value: base, failure: undefined }
      }) as never

      const view = render(
        <CompanionPromises
          active
          t={tZh}
          useResource={useResource}
          subscribeChanges={(refresh) => { notifyChange = refresh }}
          onPromisesChanged={onPromisesChanged}
          companionActions={{
            savePersona: vi.fn(),
            setGrowthEnabled: vi.fn(),
            addGrowth: vi.fn(),
            editGrowth: vi.fn(),
            removeGrowth: vi.fn(),
            applyLife,
          }}
        />,
      )

      expect(addresses.at(-1)?.endsWith('/0')).toBe(true)
      act(() => { notifyChange?.('memory') })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(addresses.at(-1)?.endsWith('/0')).toBe(true)

      act(() => { notifyChange?.('companion') })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })
      expect(addresses.at(-1)?.endsWith('/1')).toBe(true)

      const card = screen.getByRole('region', { name: zh.companionPromisesHeading })
      fireEvent.click(within(card).getByRole('button', { name: zh.lifeRemove }))
      expect(applyLife).not.toHaveBeenCalled()
      fireEvent.click(within(card).getByRole('button', { name: zh.cancelSettings }))
      expect(applyLife).not.toHaveBeenCalled()
      expect(within(card).getByRole('button', { name: zh.lifeMarkDone })).toBeTruthy()

      fireEvent.click(within(card).getByRole('button', { name: zh.lifeRemove }))
      await act(async () => {
        fireEvent.click(within(card).getByRole('button', { name: zh.lifeConfirmRemove }))
      })
      expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-remove', id: 'p-del' }, expect.any(AbortSignal))
      expect(onPromisesChanged).toHaveBeenCalledTimes(1)

      shouldFail = true
      view.rerender(
        <CompanionPromises
          active
          t={tZh}
          useResource={useResource}
          subscribeChanges={(refresh) => { notifyChange = refresh }}
          onPromisesChanged={onPromisesChanged}
          companionActions={{
            savePersona: vi.fn(),
            setGrowthEnabled: vi.fn(),
            addGrowth: vi.fn(),
            editGrowth: vi.fn(),
            removeGrowth: vi.fn(),
            applyLife,
          }}
        />,
      )
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toContain(zh.lifeReadFailed)
      expect(alert.textContent).toContain('companion offline')
      shouldFail = false
      fireEvent.click(within(alert).getByRole('button', { name: zh.lifeRetry }))
      expect(screen.getByRole('region', { name: zh.companionPromisesHeading })).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
