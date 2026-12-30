// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompanionStyle, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryOwnerCommand, MemoryRecord, MemoryScope } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BodyActionFeedback } from '../src/client/BodyActionFeedback.tsx'
import { CompanionLifeHero } from '../src/client/CompanionLifeHero.tsx'
import { CompanionPage, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import { CompanionPromises } from '../src/client/CompanionPromises.tsx'
import { CompanionSummary } from '../src/client/CompanionSummary.tsx'
import { HeroMemoryLensOption } from '../src/client/HeroMemoryLensOption.tsx'
import { MemoryEntry, type MemoryEntryProps } from '../src/client/MemoryEntry.tsx'
import { MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { MemoryToolChip } from '../src/client/MemoryToolChip.tsx'
import { NS, zh } from '../src/client/locales.ts'
import { personaUiZh } from '../src/client/companion-persona-locales.ts'
import { lifeEn, lifeZh, type LifeKey } from '../src/client/lifestyle-locales.ts'
import { createLiveExpressionTracker } from '../src/client/mount-helpers.ts'
import { mergeLiveHeroTelemetry, useCompanionVitalsPoll } from '../src/client/useCompanionVitalsPoll.ts'
import { bindOwnerCorrectWithIntent } from '../src/client/v4-actions.ts'
import type { CompanionLifeHeroSnapshot, CompanionPageView, MemoryPageView } from '../src/client/types.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const zhDict: Readonly<Record<string, string>> = zh

const tZh: TranslateNS<typeof NS> = (key, params) => {
  let out: string = zhDict[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

const tLifeZh = (key: LifeKey): string => lifeZh[key]
const tLifeEn = (key: LifeKey): string => lifeEn[key]

const baseStyle: CompanionStyle = {
  length: 'short',
  sass: 1,
  playfulness: 50,
  proactivity: 50,
  cute: 1,
  action: 0,
  swearLevel: 'off',
  swearWords: [],
  filler: true,
  selfMock: true,
  custom: '',
}

const basePersona: PersonaRecord = {
  name: '大肥鱼',
  description: '桌面搭子',
  style: baseStyle,
  silent: false,
  growthEnabled: true,
  growth: [],
}

function makeCurrentSnapshot(overrides: Partial<CompanionPageView['current']> = {}): CompanionPageView['current'] {
  return {
    persona: { name: basePersona.name, description: basePersona.description, style: baseStyle },
    silent: false,
    proactivity: 50,
    growthEnabled: true,
    growthPolicy: 'policy',
    growth: [],
    mood: {
      label: '平静',
      current: { energy: 0.6, warmth: 0.5, calm: 0.7 },
      updatedAt: 1,
      reason: '',
      lastSource: null,
      simulated: true,
    },
    vitals: {
      current: { hunger: 0.4, thirst: 0.3, sleepiness: 0.6 },
      label: '有点困',
      hints: [],
      updatedAt: 1,
      lastSource: null,
      simulated: true,
    },
    ...overrides,
  }
}

function makeHeroSnapshot(overrides: Partial<CompanionLifeHeroSnapshot> = {}): CompanionLifeHeroSnapshot {
  return {
    name: '大肥鱼',
    silent: false,
    moodLabel: '精神满满',
    vitals: { hunger: 0.15, thirst: 0.2, sleepiness: 0.1, label: '状态很好' },
    ambientNow: {
      simulated: true,
      activity: '写代码',
      location: '书桌',
      start: '09:00',
      end: '11:00',
      resting: 'awake',
      duePromises: [],
      timeline: [],
      summary: '在书桌写代码',
    },
    relationship: {
      stageId: 'partner',
      stageLabel: '并肩搭子',
      toneHint: '自然',
      score: 0.55,
      progressPercent: 55,
      companionDays: 7,
      promisesKept: 2,
      milestones: [],
    },
    autoScheduleEnabled: true,
    diaryHour: 23,
    vibePreset: 'normal-buddy',
    ...overrides,
  }
}

function makeRecord(id: string, text: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: id as MemoryId,
    factId: `fact-${id}` as MemoryId,
    category: 'user_fact',
    text,
    scope: { kind: 'global' },
    source: { sessionId: 'sess-1' as SessionId, seqs: [1], detail: '对话记录', nature: 'reported' },
    createdAt: '2026-10-01T08:00:00.000Z',
    lastUsedAt: '2026-10-10T08:00:00.000Z',
    useCount: 2,
    status: 'active',
    approvedBy: 'owner',
    ...extra,
  }
}

function makePageView(records: MemoryRecord[], extra: Partial<MemoryPageView> = {}): MemoryPageView {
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
    pendingPages: 0,
    approvedPages: records.length > 0 ? 1 : 0,
    historyPages: 0,
    evolutionPages: 0,
    ...extra,
  }
}

describe('Companion energy localization, live polling, and memory lens/mute/intent UI fixes', () => {
  it('localizes BodyActionFeedback energy delta as 活力 / Vitality instead of raw 精力', () => {
    const feedback = {
      kind: 'outcome' as const,
      outcome: {
        action: 'comfort' as const,
        moodLabelBefore: '低落',
        moodLabelAfter: '安心',
        deltas: [
          { key: 'energy', label: '精力', delta: 6 },
          { key: 'valence', label: '愉悦', delta: 8 },
          { key: 'custom_metric', label: '自定义', delta: -2 },
        ],
        intimacyDelta: 1,
        saturated: false,
        reactionLine: '好多了',
      },
    }

    const zhView = render(<BodyActionFeedback feedback={feedback} t={tLifeZh} />)
    expect(zhView.container.textContent).toContain(`${lifeZh.lifeEnergy} +6`)
    expect(zhView.container.textContent).toContain(`${lifeZh.lifeValence} +8`)
    expect(zhView.container.textContent).toContain('自定义 -2')
    expect(zhView.container.textContent).not.toContain('精力 +6')
    zhView.unmount()

    const enView = render(<BodyActionFeedback feedback={feedback} t={tLifeEn} />)
    expect(enView.container.textContent).toContain(`${lifeEn.lifeEnergy} +6`)
    expect(enView.container.textContent).toContain(`${lifeEn.lifeValence} +8`)
    expect(enView.container.textContent).toContain('自定义 -2')
    enView.unmount()

    const vitalFeedback = {
      kind: 'outcome' as const,
      outcome: {
        action: 'feed' as const,
        moodLabelBefore: '微饿',
        moodLabelAfter: '满足',
        deltas: [
          { key: 'satiety', label: 'satiety', delta: 35 },
          { key: 'hydration', label: 'hydration', delta: 20 },
          { key: 'sleepiness', label: 'sleepiness', delta: 15 },
          { key: 'energy', label: 'energy', delta: 5 },
        ],
        intimacyDelta: 1,
        saturated: false,
        reactionLine: '吃得好开心！',
      },
    }
    const vitalZhView = render(<BodyActionFeedback feedback={vitalFeedback} t={tLifeZh} />)
    expect(vitalZhView.container.textContent).toContain(`${lifeZh.lifeHunger} +35%`)
    expect(vitalZhView.container.textContent).toContain(`${lifeZh.lifeThirst} +20%`)
    expect(vitalZhView.container.textContent).toContain(`${lifeZh.lifeSleepiness} +15%`)
    expect(vitalZhView.container.textContent).toContain(`${lifeZh.lifeEnergy} +5`)
    vitalZhView.unmount()

    const vitalEnView = render(<BodyActionFeedback feedback={vitalFeedback} t={tLifeEn} />)
    expect(vitalEnView.container.textContent).toContain(`${lifeEn.lifeHunger} +35%`)
    expect(vitalEnView.container.textContent).toContain(`${lifeEn.lifeThirst} +20%`)
    expect(vitalEnView.container.textContent).toContain(`${lifeEn.lifeSleepiness} +15%`)
    expect(vitalEnView.container.textContent).toContain(`${lifeEn.lifeEnergy} +5`)
    vitalEnView.unmount()

    const voidRestView = render(<BodyActionFeedback feedback={{ kind: 'void', action: 'rest' }} t={tLifeZh} />)
    expect(voidRestView.container.textContent).toContain(lifeZh.lifeRest)
    expect(voidRestView.container.textContent).toContain(lifeZh.lifeSaved)
  })

  it('propagates recentPetMoment, ambientNow, recentLearningHighlights, name, diaryHour, and milestone achieved transitions in mergeLiveHeroTelemetry', () => {
    const base = makeHeroSnapshot({
      name: '小满',
      diaryHour: 22,
      relationship: {
        stageId: 'partner',
        stageLabel: '并肩搭子',
        toneHint: '自然',
        score: 0.6,
        progressPercent: 60,
        companionDays: 10,
        promisesKept: 2,
        milestones: [
          { id: 'm-1', title: '第一次约定', detail: '兑现承诺', achieved: false },
        ],
      },
    })

    // Identical telemetry returns previous reference unchanged
    expect(mergeLiveHeroTelemetry(base, structuredClone(base))).toBe(base)

    const updated = makeHeroSnapshot({
      name: '小满·新名',
      diaryHour: 23,
      ambientNow: {
        simulated: true,
        activity: '窗边小憩',
        location: '阳台',
        start: '14:00',
        end: '15:00',
        resting: 'nap',
        summary: '窗边小憩 · 阳台',
        duePromises: [],
        timeline: [{ title: '窗边小憩', start: '14:00', end: '15:00', kind: 'rest', active: true }],
      },
      recentPetMoment: {
        kind: 'feed',
        at: 1000,
        expiresAt: 601_000,
        summary: '刚吃过小零食，心情很满足',
      },
      recentLearningHighlights: [
        { topic: '快速排序', kind: 'aha', at: 2000 },
      ],
      relationship: {
        ...base.relationship,
        milestones: [
          { id: 'm-1', title: '第一次约定', detail: '兑现承诺', achieved: true, achievedAt: 3000 },
        ],
      },
      // Local preference edits in base should stay preserved
      vibePreset: 'chatty-clingy',
      autoScheduleEnabled: false,
    })

    const merged = mergeLiveHeroTelemetry(base, updated)
    expect(merged).not.toBe(base)
    expect(merged.name).toBe('小满·新名')
    expect(merged.diaryHour).toBe(23)
    expect(merged.ambientNow.activity).toBe('窗边小憩')
    expect(merged.recentPetMoment?.summary).toBe('刚吃过小零食，心情很满足')
    expect(merged.recentLearningHighlights?.[0]?.topic).toBe('快速排序')
    expect(merged.relationship.milestones[0]?.achieved).toBe(true)
    expect(merged.relationship.milestones[0]?.achievedAt).toBe(3000)
    // Preserves local preference fields from base
    expect(merged.vibePreset).toBe(base.vibePreset)
    expect(merged.autoScheduleEnabled).toBe(base.autoScheduleEnabled)

    // Deleting the last diary (diaryCount -> 0, latestDiary omitted) clears previous latestDiary
    const withDiary = makeHeroSnapshot({
      diaryCount: 1,
      latestDiary: { id: 'd-1', date: '2026-11-12', snippet: '旧日记', moodLabel: '平静', createdAt: 1000 },
    })
    const afterDelete = mergeLiveHeroTelemetry(withDiary, makeHeroSnapshot({ diaryCount: 0 }))
    expect(afterDelete.diaryCount).toBe(0)
    expect(afterDelete.latestDiary).toBeUndefined()
  })

  it('disables Hero comfort/annoy/calm buttons when bodyEnabled or moodEnabled is false', async () => {
    const actBody = vi.fn(async () => {})
    const view = render(
      <CompanionLifeHero
        t={tZh}
        persona={basePersona}
        current={makeCurrentSnapshot()}
        initialSnapshot={makeHeroSnapshot({ bodyEnabled: false, moodEnabled: true })}
        actions={{ actBody }}
      />,
    )
    const group = screen.getByRole('group', { name: zh.lifeBodyActions })
    for (const label of [zh.lifeComfort, zh.lifeAnnoy, zh.lifeCalm] as const) {
      const btn = within(group).getByRole('button', { name: label })
      expect(btn).toHaveProperty('disabled', true)
      expect(btn.getAttribute('title')).toBe(personaUiZh.bodyActionsNeedEnabled)
      await act(async () => { fireEvent.click(btn) })
    }
    expect(actBody).not.toHaveBeenCalled()

    view.rerender(
      <CompanionLifeHero
        t={tZh}
        persona={basePersona}
        current={{ ...makeCurrentSnapshot(), moodEnabled: false }}
        initialSnapshot={makeHeroSnapshot({ bodyEnabled: true, moodEnabled: false })}
        actions={{ actBody }}
      />,
    )
    for (const label of [zh.lifeComfort, zh.lifeAnnoy, zh.lifeCalm] as const) {
      const btn = within(screen.getByRole('group', { name: zh.lifeBodyActions })).getByRole('button', { name: label })
      expect(btn).toHaveProperty('disabled', true)
      expect(btn.getAttribute('title')).toBe(personaUiZh.bodyMoodActionsNeedEnabled)
    }
    expect(actBody).not.toHaveBeenCalled()
  })

  it('recovers from null snapshot in useCompanionVitalsPoll and merges diary/relationship/scheduler updates', async () => {
    vi.useFakeTimers()
    try {
      const firstRecovered = makeHeroSnapshot({
        moodLabel: '元气',
        vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.15, label: '不错' },
        diaryCount: 1,
        latestDiary: { id: 'd-1', date: '2026-12-29', moodLabel: '元气', snippet: '第一篇日记', createdAt: 10 },
      })
      const secondUpdate = makeHeroSnapshot({
        moodLabel: '平静',
        vitals: { hunger: 0.3, thirst: 0.2, sleepiness: 0.25, label: '正常' },
        diaryCount: 2,
        latestDiary: { id: 'd-2', date: '2026-12-29', moodLabel: '平静', snippet: '第二篇日记', createdAt: 20 },
        relationship: { ...firstRecovered.relationship, promisesKept: 5, score: 0.72, progressPercent: 72 },
        lifeSchedulerStatus: {
          autoEnabled: true,
          lastRunAt: 99,
          lastDiaryDate: '2026-12-29',
          lastDreamDate: null,
          lastSkipReason: null,
          lastError: null,
          nextWakeupAt: 200,
        },
      })
      const readVitals = vi.fn()
        .mockResolvedValueOnce(firstRecovered)
        .mockResolvedValueOnce(secondUpdate)

      function PollHarness() {
        const [snap, setSnap] = useState<CompanionLifeHeroSnapshot | null>(null)
        useCompanionVitalsPoll(readVitals, 'sess-poll' as SessionId, setSnap)
        return (
          <div>
            <span data-testid="mood">{snap?.moodLabel ?? 'empty'}</span>
            <span data-testid="diary">{snap?.latestDiary?.snippet ?? 'none'}</span>
            <span data-testid="count">{String(snap?.diaryCount ?? 0)}</span>
            <span data-testid="promises">{String(snap?.relationship.promisesKept ?? 0)}</span>
            <span data-testid="scheduler">{String(snap?.lifeSchedulerStatus?.lastRunAt ?? 0)}</span>
          </div>
        )
      }

      const view = render(<PollHarness />)
      expect(screen.getByTestId('mood').textContent).toBe('empty')

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(screen.getByTestId('mood').textContent).toBe('元气')
      expect(screen.getByTestId('diary').textContent).toBe('第一篇日记')
      expect(screen.getByTestId('count').textContent).toBe('1')

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(screen.getByTestId('mood').textContent).toBe('平静')
      expect(screen.getByTestId('diary').textContent).toBe('第二篇日记')
      expect(screen.getByTestId('count').textContent).toBe('2')
      expect(screen.getByTestId('promises').textContent).toBe('5')
      expect(screen.getByTestId('scheduler').textContent).toBe('99')

      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('polls vitals and mood while CompanionSummary is open and cleans up timers on unmount', async () => {
    vi.useFakeTimers()
    try {
      const readVitals = vi.fn(async () => makeHeroSnapshot({
        moodLabel: '神清气爽',
        vitals: { hunger: 0.1, thirst: 0.1, sleepiness: 0.05, label: '精力充沛' },
      }))
      const onRefresh = vi.fn()
      const view = render(
        <CompanionSummary
          persona={basePersona}
          current={makeCurrentSnapshot()}
          t={tZh}
          sessionId={'sess-sum' as SessionId}
          readVitals={readVitals}
          onRefresh={onRefresh}
        />,
      )

      expect(screen.getByRole('meter', { name: zh.sleepiness }).getAttribute('aria-valuenow')).toBe('40')
      expect(screen.getByText('有点困')).toBeTruthy()

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(readVitals).toHaveBeenCalledTimes(1)
      expect(onRefresh).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('meter', { name: zh.sleepiness }).getAttribute('aria-valuenow')).toBe('95')
      expect(screen.getByText('精力充沛')).toBeTruthy()
      expect(screen.getByText('神清气爽')).toBeTruthy()

      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('passively transitions a pending promise to overdue in CompanionPromises as time advances', async () => {
    vi.useFakeTimers()
    try {
      const start = new Date(2026, 11, 29, 10, 0, 0).getTime()
      vi.setSystemTime(start)
      const dueAt = start + 30_000
      const base = lifestyleFixture()
      base.life.promises = [{
        id: 'p-pass',
        text: '十点零半分喝水',
        dueAt,
        status: 'pending',
        source: 'user',
        conversation: 'c1',
        createdAt: start - 10_000,
        doneAt: 0,
        remindedAt: 0,
      }]
      const useResource = (() => ({ status: 'live', value: base, failure: undefined })) as never
      const view = render(
        <CompanionPromises
          active
          t={tZh}
          useResource={useResource}
          companionActions={{ applyLife: vi.fn(async () => {}) }}
        />,
      )

      expect(view.container.querySelector('[data-avenlo-promise-overdue-badge]')).toBeNull()

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(view.container.querySelector('[data-avenlo-promise-overdue-badge]')).not.toBeNull()

      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('always shows SessionMemoryLensBar in normal header popover and exposes inline 立即整理 button', async () => {
    const setSessionLens = vi.fn(async () => {})
    const consolidateNow = vi.fn(async () => ({
      committed: [{ id: 'c1', text: '偏好 pnpm', sourceRefs: [] }],
      drafts: [],
    }))
    const pageData = makePageView([makeRecord('r1', '偏好简洁回答')])
    const useResource = ((address: string) => address === ''
      ? { status: 'none', value: undefined, failure: undefined }
      : { status: 'live', value: pageData, failure: undefined }) as MemoryEntryProps['useResource']

    render(
      <MemoryEntry
        t={tZh}
        useResource={useResource}
        sessionId={'sess-pop' as SessionId}
        review={vi.fn(async () => ({}))}
        remember={vi.fn(async () => ({}))}
        correct={vi.fn(async () => ({}))}
        forget={vi.fn(async () => ({}))}
        changeScope={vi.fn(async () => ({}))}
        undo={vi.fn(async () => ({}))}
        setCautious={vi.fn(async () => ({}))}
        capsuleRuntime={{
          readCapsuleStatus: async () => ({
            cueStatus: { count: 2, shouldPrompt: true },
            pendingDraftsCount: 0,
          }),
          setSessionLens,
          consolidateNow,
        }}
      />,
    )

    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByRole('button', { name: zh.trigger }))

    const dialog = screen.getByRole('dialog', { name: zh.title })
    // SessionMemoryLensBar is visible in normal header popover without needing memoryOnlyPopover
    expect(dialog.querySelector('[data-avenlo-capsule-memory-lens]')).not.toBeNull()

    // Inline 立即整理 button triggers consolidateNow and renders feedback
    const consolidateBtn = within(dialog).getByRole('button', { name: zh.popoverConsolidateNowBtn })
    await act(async () => { fireEvent.click(consolidateBtn) })
    expect(consolidateNow).toHaveBeenCalledWith('sess-pop', 'manual', expect.any(AbortSignal))
    await waitFor(() => {
      expect(within(dialog).getByRole('status').textContent).toContain('已记住 1 条')
    })
  })

  it('hydrates MemoryToolChip initial mutedIds and preserves muted state across remount', async () => {
    const tracker = createLiveExpressionTracker()
    const sid = 'sess-mute-persist' as SessionId
    const EMPTY: readonly string[] = []
    const hydrateMutedIds = vi.fn(async () => {
      tracker.update({ mutedIds: ['mem-1' as MemoryId] }, sid)
    })
    const muteMemoryForSession = vi.fn(async (_s: SessionId, id: string) => {
      const prev = tracker.getSnapshot(sid).mutedIds ?? []
      tracker.update({ mutedIds: [...prev, id as MemoryId] }, sid)
    })
    const unmuteMemoryForSession = vi.fn(async (_s: SessionId, id: string) => {
      const prev = tracker.getSnapshot(sid).mutedIds ?? []
      tracker.update({ mutedIds: prev.filter(item => item !== id) }, sid)
    })
    const chipProps = {
      phase: 'result' as const,
      toolName: 'avenlo_memory_search',
      sessionId: sid,
      t: tZh,
      undoMemoryWrite: vi.fn(async () => {}),
      muteMemoryForSession,
      unmuteMemoryForSession,
      getMutedIds: () => tracker.getSnapshot(sid).mutedIds ?? EMPTY,
      subscribeMutedIds: (listener: () => void) => tracker.subscribe(listener),
      hydrateMutedIds,
      block: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            records: [
              { id: 'mem-1', text: '第一条召回记忆' },
              { id: 'mem-2', text: '第二条召回记忆' },
            ],
          }),
        }],
      },
    }

    const first = render(<MemoryToolChip {...chipProps} />)
    await waitFor(() => { expect(hydrateMutedIds).toHaveBeenCalledTimes(1) })
    fireEvent.click(screen.getByRole('button', { name: '已按 2 条记忆与习惯参考回答' }))
    expect(screen.getByText(zh.memoryAttributionMuted)).toBeTruthy()

    // Mute second item, then unmount & remount to simulate scroll virtualization
    fireEvent.click(screen.getByRole('button', { name: tZh('memoryAttributionMuteAria', { text: '第二条召回记忆' }) }))
    await waitFor(() => {
      expect(screen.getAllByText(zh.memoryAttributionMuted)).toHaveLength(2)
    })
    first.unmount()

    render(<MemoryToolChip {...chipProps} hydrateMutedIds={undefined} />)
    fireEvent.click(screen.getByRole('button', { name: '已按 2 条记忆与习惯参考回答' }))
    expect(screen.getAllByText(zh.memoryAttributionMuted)).toHaveLength(2)
  })

  it('wires owner full-page correctWithIntent through prepareMemory with evolutionIntent', async () => {
    const rec = makeRecord('owner-1', '住在杭州西湖区')
    const pageData = makePageView([rec])
    const prepareMemory = vi.fn(async (command: MemoryOwnerCommand) => ({
      id: 'plan-1',
      requiresConfirmation: false,
      summary: 'correct',
      before: [rec],
      after: [],
      command,
    }))
    const commitMemory = vi.fn(async () => ({}))
    const ownerProps = {
      t: tZh,
      useResource: (() => ({ status: 'live', value: pageData, failure: undefined })) as CompanionPageProps['useResource'],
      useSessions: selector => selector({ byId: {} } as never),
      useWorkspaces: selector => selector({ items: [] } as never),
      prepareMemory,
      commitMemory,
      cancelMemory: vi.fn(async () => {}),
    } as Partial<CompanionPageProps> as CompanionPageProps

    render(<CompanionPage {...ownerProps} />)
    fireEvent.click(screen.getByRole('button', { name: zh.recordUiMoreActions }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.edit }))

    // Owner full-page editor exposes correctionIntentLabel (change vs correct)
    const intentGroup = screen.getByRole('group', { name: zh.correctionIntentLabel })
    fireEvent.click(within(intentGroup).getByRole('button', { name: zh.correctionIntentCorrect }))
    fireEvent.change(screen.getByLabelText(zh.memoryText), { target: { value: '更正：住在杭州滨江区' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.saveCorrection })) })

    expect(prepareMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'correct',
        id: 'owner-1',
        text: '更正：住在杭州滨江区',
        evolutionIntent: 'correct',
      }),
      expect.any(AbortSignal),
    )

    // Direct bindOwnerCorrectWithIntent helper also forwards evolutionIntent cleanly
    const prepareOwner = vi.fn(async (command: MemoryOwnerCommand) => ({
      ok: true as const,
      value: { id: 'p2', requiresConfirmation: false, summary: '', before: [], after: [], command },
    }))
    const commitOwner = vi.fn(async () => ({ ok: true as const, value: {} }))
    const cancelOwner = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const ownerCorrect = bindOwnerCorrectWithIntent({ prepareOwner, commitOwner, cancelOwner })
    await ownerCorrect('owner-1' as MemoryId, '新地址', undefined, 'change', new AbortController().signal)
    expect(prepareOwner).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'correct', id: 'owner-1', text: '新地址', evolutionIntent: 'change' }),
      expect.any(AbortSignal),
    )
  })

  it('shows session-paused and session-muted indicators with one-click unmute in MemoryRecordRow', async () => {
    const globalRec = makeRecord('rec-g', '全局偏好：喜欢深色主题', { scope: { kind: 'global' } })
    const wsRec = makeRecord('rec-w', '本项目使用 Vitest', {
      scope: { kind: 'workspace', workspaceId: 'ws-1' as Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] },
    })
    const onUnmute = vi.fn(async () => {})
    const commonRowProps = {
      ready: true,
      draft: undefined,
      t: tZh,
      correct: vi.fn(async () => ({})),
      forget: vi.fn(async () => ({})),
      changeScope: vi.fn(async () => ({})),
      perform: async (op: (signal: AbortSignal) => Promise<{ cancelled?: boolean }>) => op(new AbortController().signal),
    }

    // 1. Muted record shows muted badge + one-click unmute button
    const mutedView = render(
      <ul>
        <MemoryRecordRow
          {...commonRowProps}
          record={globalRec}
          sessionPolicy={{ lens: 'full', mutedIds: ['rec-g' as MemoryId] }}
          onUnmuteFromSession={onUnmute}
        />
      </ul>,
    )
    expect(screen.getByText(zh.memoryRowMutedInSession)).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: tZh('memoryAttributionUnmuteAria', { text: globalRec.text }) }))
    })
    expect(onUnmute).toHaveBeenCalledWith('rec-g', expect.any(AbortSignal))
    mutedView.unmount()

    // 2. Incognito lens pauses all rows
    const incogView = render(
      <ul>
        <MemoryRecordRow
          {...commonRowProps}
          record={wsRec}
          sessionPolicy={{ lens: 'incognito', mutedIds: [] }}
        />
      </ul>,
    )
    expect(screen.getByText(zh.memoryRowPausedIncognito)).toBeTruthy()
    incogView.unmount()

    // 3. Workspace lens pauses global rows but leaves workspace rows active
    render(
      <ul>
        <MemoryRecordRow
          {...commonRowProps}
          record={globalRec}
          sessionPolicy={{ lens: 'workspace', mutedIds: [] }}
        />
        <MemoryRecordRow
          {...commonRowProps}
          record={wsRec}
          sessionPolicy={{ lens: 'workspace', mutedIds: [] }}
        />
      </ul>,
    )
    expect(screen.getAllByText(zh.memoryRowPausedWorkspace)).toHaveLength(1)
  })

  it('switches pre-Turn-1 memory lens cleanly in HeroMemoryLensOption', async () => {
    const tracker = createLiveExpressionTracker()
    const sid = 'sess-hero-lens' as SessionId
    const setSessionLens = vi.fn(async (_id: SessionId, lens: 'full' | 'workspace' | 'incognito') => {
      tracker.update({ sessionLens: lens }, sid)
    })
    render(
      <HeroMemoryLensOption
        t={tZh}
        sessionId={sid}
        getLens={() => tracker.getSnapshot(sid).sessionLens ?? 'full'}
        subscribeLens={listener => tracker.subscribe(listener)}
        setSessionLens={setSessionLens}
      />,
    )
    const incognitoBtn = screen.getByRole('button', { name: zh.capsuleMemoryLensIncognito })
    expect(incognitoBtn.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { fireEvent.click(incognitoBtn) })
    expect(setSessionLens).toHaveBeenCalledWith(sid, 'incognito', expect.any(AbortSignal))
    expect(incognitoBtn.getAttribute('aria-pressed')).toBe('true')
  })
})
