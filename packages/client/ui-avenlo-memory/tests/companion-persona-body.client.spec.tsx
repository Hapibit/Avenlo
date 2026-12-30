// @vitest-environment jsdom
/** Comprehensive unit & integration tests for PersonaTree review, local rhythm card, BodyPane decoupling, and summary/trial clarity. */
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  BodyOverview,
  CompanionSnapshot,
  CompanionUserRhythmSummary,
  GrowthId,
  GrowthTrait,
  PersonaRecord,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BodyPane } from '../src/client/BodyPane.tsx'
import { CompanionPersonaTreePanel, type PersonaTreeView } from '../src/client/CompanionPersonaTreePanel.tsx'
import { CompanionRhythmCard, formatActiveHourWindow, formatRhythmHourSpans } from '../src/client/CompanionRhythmCard.tsx'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { CompanionSummary } from '../src/client/CompanionSummary.tsx'
import { personaUiEn, personaUiZh, tp } from '../src/client/companion-persona-locales.ts'
import { lifeEn, lifeZh, type LifeKey } from '../src/client/lifestyle-locales.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import type { CompanionEditDrafts } from '../src/client/types.ts'

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

const zhT = ((key: MemoryKey, params?: Record<string, string | number>) => {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}) as Parameters<typeof CompanionSettings>[0]['t']

const enT = ((key: MemoryKey, params?: Record<string, string | number>) => {
  let text: string = en[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}) as Parameters<typeof CompanionSettings>[0]['t']

const lifeZhT = (key: LifeKey): string => lifeZh[key]
const lifeEnT = (key: LifeKey): string => lifeEn[key]

function makeTrait(overrides: Partial<Omit<GrowthTrait, 'id'>> & { id: string; text: string }): GrowthTrait {
  const { id, ...rest } = overrides
  return {
    source: 'sess-1',
    weight: 2,
    pinned: false,
    enabled: true,
    createdAt: 100,
    updatedAt: 200,
    ...rest,
    id: id as GrowthId,
  }
}

function makePersona(growth: GrowthTrait[] = []): PersonaRecord {
  return {
    name: '小满',
    description: '沉稳温暖的桌面共学伙伴',
    style: {
      length: 'normal',
      sass: 1,
      playfulness: 48,
      proactivity: 52,
      cute: 0,
      action: 0,
      swearLevel: 'off',
      swearWords: [],
      filler: true,
      selfMock: false,
      custom: '',
    },
    silent: false,
    growthEnabled: true,
    growth,
  }
}

function makeSnapshot(persona: PersonaRecord, overrides: Partial<CompanionSnapshot> = {}): CompanionSnapshot {
  return {
    persona: { name: persona.name, description: persona.description, style: persona.style },
    silent: persona.silent,
    proactivity: persona.style.proactivity,
    growthEnabled: persona.growthEnabled,
    growthPolicy: 'policy',
    growth: persona.growth,
    mood: {
      simulated: true,
      label: '安心',
      reason: '刚一起解决了一个卡了半天的状态同步问题',
      current: { energy: 0.72, warmth: 0.8, calm: 0.84 },
      updatedAt: 100,
      lastSource: null,
    },
    vitals: {
      simulated: true,
      current: { hunger: 0.2, thirst: 0.3, sleepiness: 0.15 },
      label: '精神不错',
      hints: [],
      updatedAt: 100,
      lastSource: null,
    },
    ...overrides,
  }
}

function makeBody(overrides: Partial<BodyOverview> = {}): BodyOverview {
  return {
    simulated: true,
    moodEnabled: true,
    config: {
      enabled: true,
      cycleStart: '2026-11-01',
      cycleDays: 28,
      periodDays: 5,
      jitter: 0,
      intimacy: 120,
      note: '今天节奏很稳',
      extraPrompt: '',
      alwaysPrompt: '自然温柔地回应',
    },
    day: '2026-12-08',
    month: '2026-12',
    phase: 'follicular',
    calendar: [{ date: '2026-12-08', day: 8, phase: 'follicular', predicted: false }],
    hormones: { day: 8, cycleDays: 28, ovulationAt: 14, estrogen: 62, progesterone: 18, lh: 24 },
    forecast: {
      cycleDay: 8,
      cycleDays: 28,
      baseCycleDays: 28,
      jitter: 0,
      daysToNext: 20,
      nextStart: '2026-12-28',
      nextStartEarly: '2026-12-27',
      nextStartLate: '2026-12-29',
      avgPeriodDays: 5,
    },
    neurotransmitters: [{ key: 'dopamine', label: '多巴胺', value: 58 }],
    derived: [{ key: 'energy', label: '活力', value: 76 }],
    emotionCandidates: ['安心', '平静'],
    state: [{ key: 'soothe', label: '安抚', value: 42 }],
    physical: { hunger: 0.25, thirst: 0.35, sleepiness: 0.2, glucose: 0.78, coreTemp: 36.6, sleeping: false, sleepMode: 'awake' },
    symptoms: [],
    flow: 0,
    pain: 0,
    dream: false,
    ...overrides,
  }
}

describe('companion-persona-locales parity & copy hygiene', () => {
  it('maintains 1:1 zh/en key parity and avoids banned jargon, simulated wording, or EN em-dashes', () => {
    expect(Object.keys(personaUiZh).sort()).toEqual(Object.keys(personaUiEn).sort())
    const allZh = Object.values(personaUiZh).join('\n')
    expect(allZh).not.toMatch(/进入模型上下文|主会话|她|主人|大肥鱼|状态注入|派生量/u)
    const allEn = Object.values(personaUiEn).join('\n')
    expect(allEn).not.toContain('—')
    const bodyZh = Object.entries(personaUiZh)
      .filter(([key]) => key.startsWith('body'))
      .map(([, val]) => val)
      .join('\n')
    expect(bodyZh).not.toContain('模拟')
  })
})

describe('P0: PersonaTree evidence review in Growth section', () => {
  it('loads PersonaTree only when Growth tab is active, surfaces needs_review/demoted items, and resolves confirm & remove cleanly', async () => {
    const flaggedTrait = makeTrait({
      id: 'g-review',
      text: '聊算法时喜欢先画状态转移表',
      layer: 'pattern',
      stream: 'subjective_insight',
      evidenceStatus: 'needs_review',
      invalidatedEvidenceIds: ['mem-secret-uuid-1'],
      updatedAt: 300,
    })
    const demotedTrait = makeTrait({
      id: 'g-demoted',
      text: '偏好用夜间暗色演示图表',
      layer: 'evidence',
      evidenceStatus: 'demoted',
      invalidatedEvidenceIds: ['mem-secret-uuid-2', 'mem-secret-uuid-3'],
      weight: 0.5,
      updatedAt: 250,
    })
    const groundedTrait = makeTrait({
      id: 'g-ok',
      text: '回复保持结构清晰',
      layer: 'trait',
      evidenceStatus: 'grounded',
      updatedAt: 200,
    })

    const initialTree: PersonaTreeView = {
      roots: [],
      traits: [groundedTrait],
      patterns: [flaggedTrait],
      evidences: [demotedTrait],
      subjectiveInsights: [flaggedTrait],
      needsReviewCount: 1,
      demotedCount: 1,
    }
    const afterConfirmTree: PersonaTreeView = {
      roots: [],
      traits: [groundedTrait],
      patterns: [{ ...flaggedTrait, evidenceStatus: 'grounded' }],
      evidences: [demotedTrait],
      subjectiveInsights: [{ ...flaggedTrait, evidenceStatus: 'grounded' }],
      needsReviewCount: 0,
      demotedCount: 1,
    }
    const afterRemoveTree: PersonaTreeView = {
      roots: [],
      traits: [groundedTrait],
      patterns: [{ ...flaggedTrait, evidenceStatus: 'grounded' }],
      evidences: [],
      subjectiveInsights: [{ ...flaggedTrait, evidenceStatus: 'grounded' }],
      needsReviewCount: 0,
      demotedCount: 0,
    }

    const getPersonaTree = vi.fn(async () => initialTree)
    const resolveGrowthReview = vi.fn(async (id: GrowthId, action: 'confirm' | 'remove') => {
      if (id === ('g-review' as GrowthId) && action === 'confirm') {
        return { persona: makePersona([groundedTrait, { ...flaggedTrait, evidenceStatus: 'grounded' }, demotedTrait]), tree: afterConfirmTree }
      }
      return { persona: makePersona([groundedTrait, { ...flaggedTrait, evidenceStatus: 'grounded' }]), tree: afterRemoveTree }
    })
    const onCommitted = vi.fn()
    const persona = makePersona([groundedTrait, flaggedTrait, demotedTrait])

    function Harness() {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={persona}
          current={makeSnapshot(persona)}
          t={zhT}
          ready
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={onCommitted}
          actions={{
            savePersona: vi.fn(async () => persona),
            addGrowth: vi.fn(async () => ({ id: 'g-new' as GrowthId, retained: true, evicted: [] })),
            editGrowth: vi.fn(async () => persona),
            removeGrowth: vi.fn(async () => persona),
            getPersonaTree,
            resolveGrowthReview,
          }}
        />
      )
    }

    render(<Harness />)

    // Not fetched yet while Identity tab is active
    expect(getPersonaTree).not.toHaveBeenCalled()

    // Switch to Growth tab -> loads tree and surfaces friendly copy
    fireEvent.click(screen.getByRole('tab', { name: zh.companionSectionGrowth }))
    await waitFor(() => {
      expect(getPersonaTree).toHaveBeenCalledTimes(1)
    })

    const growthCard = screen.getByRole('region', { name: zh.growth })
    expect(growthCard.textContent).toContain(personaUiZh.growthFriendlyLimits)
    expect(growthCard.textContent).not.toContain('进入模型上下文')
    expect(growthCard.textContent).not.toContain('主会话')

    const reviewRegion = await screen.findByRole('region', { name: personaUiZh.personaTreeRegionAria })
    expect(reviewRegion.textContent).toContain('有 2 条搭子习惯关联的记忆已变更，请确认是否保留')
    expect(reviewRegion.textContent).toContain('1 条待复核 · 1 条已降权')
    expect(reviewRegion.textContent).toContain(personaUiZh.personaTreeLayerPattern)
    expect(reviewRegion.textContent).toContain(personaUiZh.personaTreeStreamInsight)
    expect(reviewRegion.textContent).toContain(personaUiZh.personaTreeLayerEvidence)
    expect(reviewRegion.textContent).toContain('待复核')
    expect(reviewRegion.textContent).toContain('已降权')
    expect(reviewRegion.textContent).toContain('2 条关联记忆已变更')
    // Never leaks raw internal memory UUIDs
    expect(reviewRegion.textContent).not.toContain('mem-secret-uuid')

    // Confirm first flagged item
    const reviewItem = within(reviewRegion).getByText(flaggedTrait.text).closest('li')!
    await act(async () => {
      fireEvent.click(within(reviewItem).getByRole('button', { name: personaUiZh.personaTreeConfirmKeep }))
    })
    expect(resolveGrowthReview).toHaveBeenCalledWith('g-review', 'confirm', expect.any(AbortSignal))
    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(within(reviewRegion).getByRole('status').textContent).toContain(personaUiZh.personaTreeKeptFeedback)
    expect(within(reviewRegion).queryByText(flaggedTrait.text)).toBeNull()

    // Remove remaining demoted item -> resolves to healthy grounded strip
    const demotedItem = within(reviewRegion).getByText(demotedTrait.text).closest('li')!
    await act(async () => {
      fireEvent.click(within(demotedItem).getByRole('button', { name: personaUiZh.personaTreeRemove }))
    })
    expect(resolveGrowthReview).toHaveBeenCalledWith('g-demoted', 'remove', expect.any(AbortSignal))
    expect(onCommitted).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('region', { name: personaUiZh.personaTreeRegionAria })).toBeNull()
    expect(screen.getByText(personaUiZh.personaTreeRemovedFeedback)).toBeTruthy()
    expect(growthCard.querySelector('[data-persona-tree-healthy="true"]')?.textContent).toContain('特质 1 · 规律 1 · 证据 0')
  })

  it('surfaces load and action errors cleanly in CompanionPersonaTreePanel and supports retry', async () => {
    const flagged = makeTrait({ id: 'g-err', text: '旧习惯待核对', evidenceStatus: 'needs_review' })
    const tree: PersonaTreeView = {
      roots: [],
      traits: [flagged],
      patterns: [],
      evidences: [],
      subjectiveInsights: [],
      needsReviewCount: 1,
      demotedCount: 0,
    }
    const getPersonaTree = vi.fn()
      .mockRejectedValueOnce(new Error('读取溯源树超时'))
      .mockResolvedValueOnce(tree)
    const resolveGrowthReview = vi.fn(async () => { throw new Error('磁盘繁忙') })

    render(
      <CompanionPersonaTreePanel
        active
        ready
        locale="zh"
        growth={[]}
        refreshSignal={0}
        getPersonaTree={getPersonaTree}
        resolveGrowthReview={resolveGrowthReview}
        onResolved={vi.fn()}
      />,
    )

    const loadAlert = await screen.findByRole('alert')
    expect(loadAlert.textContent).toContain('读取溯源树超时')
    fireEvent.click(within(loadAlert).getByRole('button', { name: personaUiZh.personaTreeRetry }))

    const reviewRegion = await screen.findByRole('region', { name: personaUiZh.personaTreeRegionAria })
    await act(async () => {
      fireEvent.click(within(reviewRegion).getByRole('button', { name: personaUiZh.personaTreeConfirmKeep }))
    })
    expect(within(reviewRegion).getByRole('alert').textContent).toContain('磁盘繁忙')
    expect(within(reviewRegion).getByText('旧习惯待核对')).toBeTruthy()
  })
})

describe('P0: 7-day local desktop rhythm summary card & inline two-step clear', () => {
  it('formats hour windows and spans accurately', () => {
    expect(formatActiveHourWindow(9, 22)).toBe('09:00–23:00')
    expect(formatActiveHourWindow(null, 22)).toBeNull()
    expect(formatRhythmHourSpans([9, 10, 14, 15, 16], '、')).toBe('09:00–11:00、14:00–17:00')
    expect(formatRhythmHourSpans([23], ', ')).toBe('23:00–24:00')
  })

  it('loads 7-day rhythm summary inside CompanionSettings and clears via inline two-step confirmation without window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const populated: CompanionUserRhythmSummary = {
      hasSummary: true,
      recordedDays: 5,
      sampleDays: 5,
      totalBuckets: 28,
      activeStartHour: 9,
      activeEndHour: 22,
      peakFocusHours: [9, 10, 14, 15],
      peakRelaxHours: [21, 22],
      pacingHint: '近 5 天工作日多在 09:00–11:00、14:00–16:00 保持安静专注，搭子会在专注时段安静陪伴。',
    }
    const getUserRhythmSummary = vi.fn(async () => populated)
    const clearUserRhythm = vi.fn(async () => ({ cleared: true, removedDays: 5 }))
    const persona = makePersona()

    function Harness() {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={persona}
          current={makeSnapshot(persona)}
          t={zhT}
          ready
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={vi.fn()}
          actions={{
            savePersona: vi.fn(async () => persona),
            addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
            getUserRhythmSummary,
            clearUserRhythm,
          }}
        />
      )
    }

    render(<Harness />)

    const card = await screen.findByRole('region', { name: personaUiZh.rhythmCardTitle })
    await waitFor(() => {
      expect(card.textContent).toContain('近 5 天脱敏节律，仅存本机')
    })
    expect(card.textContent).toContain('09:00–23:00')
    expect(card.textContent).toContain('09:00–11:00、14:00–16:00')
    expect(card.textContent).toContain('21:00–23:00')
    expect(card.textContent).toContain(populated.pacingHint!)

    // Step 1: click Clear -> opens inline confirmation without window.confirm
    fireEvent.click(within(card).getByRole('button', { name: personaUiZh.rhythmClearAction }))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(clearUserRhythm).not.toHaveBeenCalled()
    expect(within(card).getByText(personaUiZh.rhythmClearConfirmPrompt)).toBeTruthy()

    // Cancel keeps data intact
    fireEvent.click(within(card).getByRole('button', { name: personaUiZh.rhythmClearCancelBtn }))
    expect(clearUserRhythm).not.toHaveBeenCalled()
    expect(card.textContent).toContain('09:00–23:00')

    // Confirm clears and transitions to honest zeroed empty state
    fireEvent.click(within(card).getByRole('button', { name: personaUiZh.rhythmClearAction }))
    await act(async () => {
      fireEvent.click(within(card).getByRole('button', { name: personaUiZh.rhythmClearConfirmBtn }))
    })
    expect(clearUserRhythm).toHaveBeenCalledTimes(1)
    expect(within(card).getByRole('status').textContent).toContain('已清空本机节律记录（共清除 5 天数据）。')
    expect(card.textContent).toContain(personaUiZh.rhythmEmptyTitle)
    expect(card.textContent).toContain(personaUiZh.rhythmZeroBadge)
    const clearBtnAfter = within(card).getByRole('button', { name: personaUiZh.rhythmClearAction })
    expect(clearBtnAfter).toHaveProperty('disabled', true)
    expect(clearBtnAfter.getAttribute('title')).toBe(personaUiZh.rhythmClearEmptyHint)
  })

  it('renders honest empty state and English copy when insufficient samples exist', async () => {
    const partial: CompanionUserRhythmSummary = {
      hasSummary: false,
      recordedDays: 1,
      sampleDays: 1,
      totalBuckets: 3,
      activeStartHour: null,
      activeEndHour: null,
      peakFocusHours: [],
      peakRelaxHours: [],
      pacingHint: null,
    }
    const getUserRhythmSummary = vi.fn(async () => partial)
    const clearUserRhythm = vi.fn(async () => ({ cleared: true, removedDays: 1 }))

    render(
      <CompanionRhythmCard
        ready
        locale="en"
        getUserRhythmSummary={getUserRhythmSummary}
        clearUserRhythm={clearUserRhythm}
      />,
    )

    const card = await screen.findByRole('region', { name: personaUiEn.rhythmCardTitle })
    await waitFor(() => {
      expect(card.textContent).toContain(personaUiEn.rhythmEmptyTitle)
    })
    expect(card.textContent).toContain('Recorded 1 day(s) (3 active hour buckets)')
    // Partial recorded days can still be cleared
    expect(within(card).getByRole('button', { name: personaUiEn.rhythmClearAction })).toHaveProperty('disabled', false)
  })
})

describe('P1: BodyPane decoupling, interaction stats, optional cycle, daily prompt hint & dirty-state discard', () => {
  it('keeps general mood card visible when body.config.enabled is false while honestly gating quick actions until enabled', async () => {
    const onBodyAction = vi.fn(async () => {})
    const disabledBody = makeBody({
      moodEnabled: true,
      config: {
        ...makeBody().config,
        enabled: false,
        cycleStart: '',
        petCount: 7,
        sootheCount: 3,
        treatCount: 4,
        firstMetAt: new Date(2026, 10, 5, 12, 0, 0).getTime(),
      },
      phase: null,
      hormones: null,
      forecast: null,
      calendar: [],
    })

    const view = render(
      <BodyPane
        body={disabledBody}
        t={lifeZhT}
        disabled={false}
        run={(op) => { void op(new AbortController().signal) }}
        onBody={vi.fn(async () => {})}
        onBodyAction={onBodyAction}
        onMonthChange={vi.fn()}
      />,
    )

    // General Mood & Vitals card remains visible despite body.config.enabled === false
    const moodCard = screen.getByRole('region', { name: lifeZh.lifeBodyCardTitle })
    expect(moodCard).toBeTruthy()
    expect(within(moodCard).getByText(personaUiZh.bodyCycleDisabledNotice)).toBeTruthy()

    // Warm shared interaction stats strip is rendered cleanly
    const statsStrip = view.container.querySelector('[data-body-interaction-stats="true"]')
    expect(statsStrip?.textContent).toContain('摸头 7 次')
    expect(statsStrip?.textContent).toContain('哄过 3 次')
    expect(statsStrip?.textContent).toContain('投喂 4 次')
    expect(statsStrip?.textContent).toContain('相遇于 2026-11-05')

    // Regression (#112): when body.config.enabled is false, all quick action buttons stay honestly disabled with tooltip
    expect(within(moodCard).getByRole('heading', { name: lifeZh.lifeBodyActions })).toBeTruthy()
    expect(within(moodCard).queryByRole('button', { name: new RegExp(lifeZh.lifeBodyActions) })).toBeNull()
    for (const label of [
      lifeZh.lifeFeed,
      lifeZh.lifeDrink,
      lifeZh.lifeRest,
      lifeZh.lifeComfort,
      lifeZh.lifeAnnoy,
      lifeZh.lifeCalm,
      lifeZh.lifeReroll,
    ] as const) {
      const btn = within(moodCard).getByRole('button', { name: label })
      expect(btn).toHaveProperty('disabled', true)
      expect(btn.getAttribute('title')).toBe(personaUiZh.bodyActionsNeedEnabled)
      await act(async () => { fireEvent.click(btn) })
    }
    expect(onBodyAction).not.toHaveBeenCalled()

    // Re-enabling body.config.enabled unlocks vitals & mood care while keeping reroll gated on cycleStart
    view.rerender(
      <BodyPane
        body={{ ...disabledBody, config: { ...disabledBody.config, enabled: true } }}
        t={lifeZhT}
        disabled={false}
        run={(op) => { void op(new AbortController().signal) }}
        onBody={vi.fn(async () => {})}
        onBodyAction={onBodyAction}
        onMonthChange={vi.fn()}
      />,
    )
    const enabledMoodCard = screen.getByRole('region', { name: lifeZh.lifeBodyCardTitle })
    for (const [label, action] of [
      [lifeZh.lifeFeed, 'feed'],
      [lifeZh.lifeDrink, 'drink'],
      [lifeZh.lifeRest, 'rest'],
      [lifeZh.lifeComfort, 'comfort'],
      [lifeZh.lifeAnnoy, 'annoy'],
      [lifeZh.lifeCalm, 'calm'],
    ] as const) {
      const btn = within(enabledMoodCard).getByRole('button', { name: label })
      expect(btn).toHaveProperty('disabled', false)
      await act(async () => { fireEvent.click(btn) })
      expect(onBodyAction).toHaveBeenLastCalledWith(action, expect.any(AbortSignal))
    }
    const rerollBtn = within(enabledMoodCard).getByRole('button', { name: lifeZh.lifeReroll })
    expect(rerollBtn).toHaveProperty('disabled', true)
    expect(rerollBtn.getAttribute('title')).toBe(personaUiZh.bodyRerollNeedsCycle)

    // Optional cycle section starts clean without fabricated calendar or "模拟" wording
    const cycleTrigger = screen.getByRole('button', { name: new RegExp(lifeZh.lifeCycleDetails) })
    expect(cycleTrigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(cycleTrigger)
    expect(screen.getByText(personaUiZh.bodyCycleNotStartedBanner)).toBeTruthy()
    expect(screen.queryByText(lifeZh.lifePredicted)).toBeNull()
    expect(view.container.textContent).not.toContain('模拟')

    // When moodEnabled is explicitly false, physical vitals & feed/drink/rest remain visible while mood tags & mood actions hide cleanly
    onBodyAction.mockClear()
    view.rerender(
      <BodyPane
        body={{ ...disabledBody, moodEnabled: false, config: { ...disabledBody.config, enabled: true } }}
        t={lifeZhT}
        disabled={false}
        run={(op) => { void op(new AbortController().signal) }}
        onBody={vi.fn(async () => {})}
        onBodyAction={onBodyAction}
        onMonthChange={vi.fn()}
      />,
    )
    const physicalOnlyCard = screen.getByRole('region', { name: lifeZh.lifeBodyCardTitle })
    expect(within(physicalOnlyCard).getByRole('meter', { name: lifeZh.lifeHunger })).toBeTruthy()
    expect(within(physicalOnlyCard).getByRole('meter', { name: lifeZh.lifeThirst })).toBeTruthy()
    expect(within(physicalOnlyCard).getByRole('meter', { name: lifeZh.lifeSleepiness })).toBeTruthy()
    expect(within(physicalOnlyCard).getByRole('button', { name: lifeZh.lifeFeed })).toHaveProperty('disabled', false)
    expect(within(physicalOnlyCard).getByRole('button', { name: lifeZh.lifeDrink })).toHaveProperty('disabled', false)
    expect(within(physicalOnlyCard).getByRole('button', { name: lifeZh.lifeRest })).toHaveProperty('disabled', false)
    expect(within(physicalOnlyCard).queryByText('安心')).toBeNull()
    expect(within(physicalOnlyCard).queryByRole('button', { name: lifeZh.lifeComfort })).toBeNull()
    expect(within(physicalOnlyCard).queryByRole('button', { name: lifeZh.lifeAnnoy })).toBeNull()
    expect(within(physicalOnlyCard).queryByRole('button', { name: lifeZh.lifeCalm })).toBeNull()
    await act(async () => { fireEvent.click(within(physicalOnlyCard).getByRole('button', { name: lifeZh.lifeFeed })) })
    expect(onBodyAction).toHaveBeenCalledWith('feed', expect.any(AbortSignal))
  })

  it('collapses advanced prompts with daily-reset extraPrompt hint and supports dirty-state indicator & discard', () => {
    const onBody = vi.fn(async () => {})
    render(
      <BodyPane
        body={makeBody()}
        t={lifeZhT}
        disabled={false}
        run={(op, _queued, done) => { void op(new AbortController().signal).then(() => { done?.() }) }}
        onBody={onBody}
        onBodyAction={vi.fn(async () => {})}
        onMonthChange={vi.fn()}
      />,
    )

    // Advanced prompts collapsed by default, labeled clearly
    const notesTrigger = screen.getByRole('button', { name: new RegExp(lifeZh.lifeMoreNotes) })
    expect(notesTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(notesTrigger.textContent).toContain(personaUiZh.bodyAdvancedPromptsExtra)
    fireEvent.click(notesTrigger)
    expect(screen.getByText(personaUiZh.bodyExtraPromptDailyHint)).toBeTruthy()

    // Initially clean & synced; no Discard button or redundant footer status text
    expect(screen.queryByText(personaUiZh.bodySyncedState)).toBeNull()
    expect(screen.queryByRole('button', { name: personaUiZh.bodyDiscardChanges })).toBeNull()
    expect(screen.getByRole('button', { name: lifeZh.lifeSaveBody })).toHaveProperty('disabled', true)

    // Edit intimacy and note -> shows header unsaved indicator, save-bar dirty count hint, and Discard button
    const intimacySlider = screen.getByRole<HTMLInputElement>('slider', { name: lifeZh.lifeIntimacy })
    const noteInput = screen.getByRole<HTMLInputElement>('textbox', { name: lifeZh.lifeBodyNote })
    fireEvent.change(intimacySlider, { target: { value: '240' } })
    fireEvent.change(noteInput, { target: { value: '午后精神很好' } })
    expect(screen.getByRole('img', { name: lifeZh.lifeUnsavedChanges })).toBeTruthy()
    expect(screen.getByText(tp('zh', 'bodyUnsavedState', { count: 2 }))).toBeTruthy()
    expect(screen.getByRole('button', { name: lifeZh.lifeSaveBody })).toHaveProperty('disabled', false)

    // Clicking Discard resets fields cleanly without calling onBody
    fireEvent.click(screen.getByRole('button', { name: personaUiZh.bodyDiscardChanges }))
    expect(onBody).not.toHaveBeenCalled()
    expect(intimacySlider.value).toBe('120')
    expect(noteInput.value).toBe('今天节奏很稳')
    expect(screen.queryByRole('img', { name: lifeZh.lifeUnsavedChanges })).toBeNull()
    expect(screen.queryByText(tp('zh', 'bodyUnsavedState', { count: 2 }))).toBeNull()
    expect(screen.getByRole('button', { name: lifeZh.lifeSaveBody })).toHaveProperty('disabled', true)
  })

  it('renders localized English BodyPane hints and discard label', () => {
    const bodyEn = makeBody({
      config: { ...makeBody().config, cycleStart: '', petCount: 2, firstMetAt: new Date(2026, 10, 5, 12, 0, 0).getTime() },
      phase: null,
      hormones: null,
    })
    render(
      <BodyPane
        body={bodyEn}
        t={lifeEnT}
        disabled={false}
        run={vi.fn()}
        onBody={vi.fn(async () => {})}
        onBodyAction={vi.fn(async () => {})}
        onMonthChange={vi.fn()}
      />,
    )
    expect(screen.getByText('Petted 2×')).toBeTruthy()
    expect(screen.getByText('Met on 2026-11-05')).toBeTruthy()
    expect(screen.queryByText(personaUiEn.bodySyncedState)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(lifeEn.lifeMoreNotes) }))
    expect(screen.getByText(personaUiEn.bodyExtraPromptDailyHint)).toBeTruthy()
  })
})

describe('P1: CompanionSummary mood.reason & posture visibility + CompanionSettings trial dirty tooltip', () => {
  it('shows the mood once in the summary and keeps posture visible when the hero owns the mood', () => {
    const persona = makePersona()
    const current = makeSnapshot(persona, {
      posture: { label: '轻声陪学', constraints: ['先给直觉', '不打断节奏'] },
    })

    // Page mode: hideMood + hideVitals -> mood.reason and posture.label are still clearly visible
    const pageView = render(
      <CompanionSummary
        persona={persona}
        current={current}
        t={zhT}
        hideMood
        hideVitals
        hidePersona
        hideGrowth
      />,
    )
    const notesRegion = screen.getByRole('region', { name: zh.posture })
    expect(notesRegion.textContent).toContain(personaUiZh.summaryMoodReasonHeading)
    expect(notesRegion.textContent).toContain(current.mood.reason)
    expect(notesRegion.textContent).toContain('轻声陪学')
    expect(notesRegion.textContent).toContain('先给直觉')
    expect(notesRegion.textContent).toContain('不打断节奏')
    pageView.unmount()

    // Standard mode via CompanionSettings with hideMood=true, hideVitals=true, hideSilentCard=true & posture
    const withPosture = render(
      <CompanionSettings
        persona={persona}
        current={current}
        t={zhT}
        ready
        hideSilentCard
        hideMood
        hideVitals
        drafts={{ identity: null, style: null, trait: '', traitEdit: null }}
        setDrafts={vi.fn()}
        onCommitted={vi.fn()}
        actions={{
          savePersona: vi.fn(async () => persona),
          addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
        }}
      />,
    )
    expect(screen.queryByText(current.mood.reason)).toBeNull()
    expect(screen.getByText('轻声陪学')).toBeTruthy()
    withPosture.unmount()

    // The hero already shows this reason, including in the single-column layout.
    const noPostureView = render(
      <CompanionSettings
        persona={persona}
        current={makeSnapshot(persona)}
        t={zhT}
        ready
        hideSilentCard
        hideMood
        hideVitals
        drafts={{ identity: null, style: null, trait: '', traitEdit: null }}
        setDrafts={vi.fn()}
        onCommitted={vi.fn()}
        actions={{
          savePersona: vi.fn(async () => persona),
          addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
        }}
      />,
    )
    expect(noPostureView.container.querySelector('[class*="studioGrid"]')?.getAttribute('data-single')).toBe('true')
    expect(noPostureView.container.querySelector('aside')).toBeNull()
    expect(screen.queryByText(current.mood.reason)).toBeNull()
  })

  it('adds an explicit tooltip and hint on disabled tryStyle button when persona or style draft is dirty (zh & en)', () => {
    const persona = makePersona()
    function DirtyTrialHarness({ translator }: { translator: Parameters<typeof CompanionSettings>[0]['t'] }) {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      return (
        <CompanionSettings
          persona={persona}
          current={makeSnapshot(persona)}
          t={translator}
          ready
          trialSessionId={'sess-1' as SessionId}
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={vi.fn()}
          actions={{
            savePersona: vi.fn(async () => persona),
            tryStyle: vi.fn(async () => '试说内容'),
          }}
        />
      )
    }

    const view = render(<DirtyTrialHarness translator={zhT} />)
    fireEvent.change(screen.getByRole('textbox', { name: zh.personaName }), { target: { value: '新名字' } })
    fireEvent.click(screen.getByRole('tab', { name: zh.companionSectionExpression }))

    const tryBtn = screen.getByRole('button', { name: zh.tryStyle })
    expect(tryBtn).toHaveProperty('disabled', true)
    expect(tryBtn.getAttribute('title')).toBe(personaUiZh.trialDirtyDisabledTooltip)
    expect(tryBtn.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByText(zh.trialSaveIdentityHint)).toBeTruthy()
    expect(screen.queryByText(personaUiZh.trialDirtyDisabledTooltip)).toBeNull()
    view.unmount()

    render(<DirtyTrialHarness translator={enT} />)
    fireEvent.change(screen.getByRole('textbox', { name: en.personaName }), { target: { value: 'New Name' } })
    fireEvent.click(screen.getByRole('tab', { name: en.companionSectionExpression }))
    const tryBtnEn = screen.getByRole('button', { name: en.tryStyle })
    expect(tryBtnEn).toHaveProperty('disabled', true)
    expect(tryBtnEn.getAttribute('title')).toBe(personaUiEn.trialDirtyDisabledTooltip)
    expect(screen.getByText(en.trialSaveIdentityHint)).toBeTruthy()
  })
})
