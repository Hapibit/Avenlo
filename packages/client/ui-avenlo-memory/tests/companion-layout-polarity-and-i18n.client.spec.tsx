// @vitest-environment jsdom
/** Regression tests covering UI, copy, polarity, and layout behavior in ui-avenlo-memory. */
import { useState } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BodyOverview, CompanionSnapshot, GrowthId, LifeOverview, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryRecord } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BodyPane } from '../src/client/BodyPane.tsx'
import { CompanionLifeHero } from '../src/client/CompanionLifeHero.tsx'
import { CompanionSettings } from '../src/client/CompanionSettings.tsx'
import { CompanionSummary } from '../src/client/CompanionSummary.tsx'
import { LifePane } from '../src/client/LifePane.tsx'
import { MemoryRecordRow } from '../src/client/MemoryRecordRow.tsx'
import { PersonalTodos } from '../src/client/PersonalTodos.tsx'
import { SchedulePane } from '../src/client/SchedulePane.tsx'
import {
  formatFriendlySessionLabel,
  formatScheduleHour,
  parseScheduleHour,
  vitalReservePercent,
} from '../src/client/lifestyle-helpers.ts'
import { lifeEn, lifeZh, type LifeKey } from '../src/client/lifestyle-locales.ts'
import { en, zh, type MemoryKey } from '../src/client/locales.ts'
import type { CompanionEditDrafts, CompanionLifeHeroSnapshot } from '../src/client/types.ts'

afterEach(cleanup)

const t = ((key: MemoryKey, params?: Record<string, string | number>) => {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replace(`{${name}}`, () => String(value))
    }
  }
  return text
}) as Parameters<typeof CompanionLifeHero>[0]['t']

const lifeT = (key: LifeKey, params?: Record<string, string | number>): string => {
  let text: string = lifeZh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replace(`{${name}}`, () => String(value))
    }
  }
  return text
}

const basePersona: PersonaRecord = {
  name: '大肥鱼',
  description: '陪你一起学习与写代码的搭子',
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
  silent: false,
  growthEnabled: true,
  growth: [{ id: 'g-1' as GrowthId, text: '喜欢先给直觉例子', source: 'manual', weight: 1, createdAt: 1, updatedAt: 1, pinned: false, enabled: true }],
}

const baseCurrent: CompanionSnapshot = {
  persona: {
    name: basePersona.name,
    description: basePersona.description,
    style: basePersona.style,
  },
  silent: false,
  proactivity: 50,
  growthEnabled: true,
  growthPolicy: '',
  growth: [],
  mood: { simulated: true, label: '平静', reason: '刚休息好', current: { energy: 0.72, warmth: 0.65, calm: 0.8 }, updatedAt: 1, lastSource: null },
  vitals: { simulated: true, current: { hunger: 0.25, thirst: 0.4, sleepiness: 0.15 }, label: '状态不错', hints: [], updatedAt: 1, lastSource: null },
}

const baseBody: BodyOverview = {
  simulated: true,
  config: { enabled: true, cycleStart: '2026-11-01', cycleDays: 28, periodDays: 5, jitter: 0, intimacy: 120, note: '', extraPrompt: '', alwaysPrompt: '' },
  day: '2026-12-08',
  month: '2026-12',
  phase: 'follicular',
  calendar: [{ date: '2026-12-08', day: 8, phase: 'follicular', predicted: false }],
  hormones: { day: 8, cycleDays: 28, ovulationAt: 14, estrogen: 60, progesterone: 20, lh: 25 },
  forecast: null,
  neurotransmitters: [],
  derived: [{ key: 'energy', label: '活力', value: 72 }],
  emotionCandidates: ['平静'],
  state: [],
  physical: { hunger: 0.25, thirst: 0.4, sleepiness: 0.15, glucose: 0.8, coreTemp: 36.6, sleeping: false, sleepMode: 'awake' },
  symptoms: [],
  flow: 0,
  pain: 0,
  dream: false,
}

const baseLife: LifeOverview = {
  settings: {
    moodEnabled: true,
    diaryEnabled: true,
    diaryHour: 23,
    reviewEnabled: true,
    reviewWeeklyDay: 0,
    reviewMonthlyDay: 1,
    promiseEnabled: true,
    scheduleEnabled: true,
    scheduleEvolveHours: 24,
    dayplanEnabled: true,
    dayplanHour: 22,
    autoScheduleEnabled: true,
    autoScheduleSessionId: null,
  },
  diary: [],
  reviews: [{ kind: 'monthly', key: '2026-12', text: '十二月状态稳步提升。', createdAt: 1, meta: {} }],
  promises: [{ id: 'p-1', text: '一起复盘算法笔记', dueAt: 0, status: 'pending', source: 'manual', conversation: '', createdAt: 1, doneAt: 0, remindedAt: 0 }],
  schedule: {
    wakeHour: 8,
    sleepHour: 23,
    note: '规律作息',
    blocks: [
      { start: 8, end: 9.5, text: '晨起梳理' },
      { start: 22.5, end: 24, text: '夜间放松' },
    ],
    evolvedAt: 0,
    updatedAt: 0,
  },
  today: {
    date: '2026-12-08',
    title: '专注日',
    mood: '平静',
    dayType: '日常',
    hint: '',
    generatedAt: '',
    changes: [],
    items: [{ start: '09:00', end: '11:00', activity: '深度编码', location: '书桌', detail: '', with: '' }],
  },
  tomorrow: {
    date: '2026-12-09',
    title: '复盘日',
    mood: '轻松',
    dayType: '日常',
    hint: '',
    generatedAt: '',
    changes: [],
    items: [{ start: '10:00', end: '12:00', activity: '整理笔记', location: '书桌', detail: '', with: '' }],
  },
  history: [],
}

describe('UI, polarity, layout and copy regressions', () => {
  it('reports identical positive reserve percentages across CompanionLifeHero, BodyPane, and CompanionSummary', () => {
    expect(vitalReservePercent(0.25)).toBe(75)
    expect(vitalReservePercent(0.4)).toBe(60)
    expect(vitalReservePercent(0.15)).toBe(85)

    const heroSnapshot: CompanionLifeHeroSnapshot = {
      name: '大肥鱼',
      silent: false,
      moodLabel: '平静',
      vitals: { hunger: 0.25, thirst: 0.4, sleepiness: 0.15, label: '状态不错' },
      ambientNow: { simulated: true, activity: '编码', summary: '编码', start: '09:00', end: '11:00', location: '书桌', resting: 'awake', duePromises: [], timeline: [] },
      relationship: { stageId: 'partner', stageLabel: '并肩搭子', progressPercent: 50, companionDays: 12, promisesKept: 2, milestones: [], toneHint: '自然亲近', score: 0.72 },
      autoScheduleEnabled: false,
      diaryHour: 23,
      vibePreset: 'normal-buddy',
    }

    const heroView = render(<CompanionLifeHero t={t} persona={basePersona} current={baseCurrent} initialSnapshot={heroSnapshot} />)
    const heroValues = [
      screen.getByRole('meter', { name: '饱腹度' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '水分' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '精力' }).getAttribute('aria-valuenow'),
    ]
    heroView.unmount()

    const bodyView = render(
      <BodyPane
        body={baseBody}
        t={lifeT}
        disabled={false}
        run={vi.fn()}
        onBody={vi.fn(async () => {})}
        onBodyAction={vi.fn(async () => {})}
        onMonthChange={vi.fn()}
      />,
    )
    const bodyValues = [
      screen.getByRole('meter', { name: '饱腹度' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '水分' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '精力' }).getAttribute('aria-valuenow'),
    ]
    bodyView.unmount()

    const summaryView = render(<CompanionSummary persona={basePersona} current={baseCurrent} t={t} />)
    const summaryValues = [
      screen.getByRole('meter', { name: '饱腹度' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '水分' }).getAttribute('aria-valuenow'),
      screen.getByRole('meter', { name: '精力' }).getAttribute('aria-valuenow'),
    ]
    summaryView.unmount()

    expect(heroValues).toEqual(['75', '60', '85'])
    expect(bodyValues).toEqual(heroValues)
    expect(summaryValues).toEqual(heroValues)
  })

  it('honestly disables auto-diary switch in CompanionLifeHero when no scheduler is wired', () => {
    render(<CompanionLifeHero t={t} persona={basePersona} current={baseCurrent} />)
    const switchBtn = screen.getByRole('switch', { name: zh.heroAutoDreamUnavailableTitle })
    expect(switchBtn.getAttribute('aria-checked')).toBe('false')
    expect(switchBtn).toHaveProperty('disabled', true)
    expect(switchBtn.getAttribute('title')).toBe(zh.heroAutoDreamUnavailableHint)
    expect(screen.getByText(zh.heroAutoDreamUnavailableHint)).toBeTruthy()
    fireEvent.click(switchBtn)
    expect(switchBtn.getAttribute('aria-checked')).toBe('false')
  })

  it('ensures cross-browser appearance:none on selects and widened capsule max-width without violating CSS gates', () => {
    const srcDir = resolve(__dirname, '../src/client')
    const entryCss = readFileSync(resolve(srcDir, 'MemoryEntry.module.css'), 'utf8')
    const lifestyleCss = readFileSync(resolve(srcDir, 'LifestylePanels.module.css'), 'utf8')
    const capsuleCss = readFileSync(resolve(srcDir, 'CompanionCapsule.module.css'), 'utf8')

    expect(entryCss).toMatch(/\.selectInput\s*\{[^}]*appearance:\s*none;[^}]*-webkit-appearance:\s*none;[^}]*-moz-appearance:\s*none;/su)
    expect(lifestyleCss).toMatch(/\.weekSelect\s*\{[^}]*appearance:\s*none;[^}]*-webkit-appearance:\s*none;[^}]*-moz-appearance:\s*none;/su)
    expect(capsuleCss).toMatch(/\.capsuleTrigger\s*\{[^}]*max-width:\s*196px;/su)
    expect(capsuleCss).toMatch(/\.moodLabel\s*\{[^}]*max-width:\s*132px;/su)
  })

  it('separates tryStyle heading from button and replaces primary variant on danger confirm modals', () => {
    const setDrafts = vi.fn()
    render(
      <CompanionSettings
        persona={basePersona}
        current={baseCurrent}
        t={t}
        ready
        trialSessionId={'s-1' as SessionId}
        evolutionSessionId={'s-1' as SessionId}
        drafts={{ identity: null, style: null, trait: '', traitEdit: null }}
        setDrafts={setDrafts}
        onCommitted={vi.fn()}
        actions={{
          savePersona: vi.fn(async () => basePersona),
          addGrowth: vi.fn(async () => ({ id: 'g-2' as GrowthId, retained: true, evicted: [] })),
          editGrowth: vi.fn(async () => basePersona),
          removeGrowth: vi.fn(async () => basePersona),
          clearGrowth: vi.fn(async () => ({ removed: 1 })),
          tryStyle: vi.fn(async () => '你好呀'),
        }}
      />,
    )

    expect(screen.getByText(zh.tryStyleTitle)).toBeTruthy()
    expect(screen.getAllByText(zh.tryStyle)).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: zh.growthClear }))
    const clearDialog = screen.getByRole('dialog', { name: zh.growthClearConfirm })
    const clearConfirm = within(clearDialog).getByRole('button', { name: zh.growthClear })
    expect(clearConfirm.getAttribute('data-variant')).not.toBe('primary')
    expect(clearConfirm.className).toMatch(/dangerConfirmBtn/u)
    fireEvent.click(within(clearDialog).getByRole('button', { name: zh.cancelSettings }))

    fireEvent.click(screen.getByRole('button', { name: zh.removeTrait }))
    const removeDialog = screen.getByRole('dialog', { name: zh.confirmRemoveTrait })
    const removeConfirm = within(removeDialog).getByRole('button', { name: zh.confirmRemove })
    expect(removeConfirm.getAttribute('data-variant')).not.toBe('primary')
    expect(removeConfirm.className).toMatch(/dangerConfirmBtn/u)
  })

  it('omits empty diary counts in LifePane, strips raw UUIDs from session select, and uses red danger confirm modals', () => {
    expect(
      formatFriendlySessionLabel(
        'session-15f025c2-4a8e-4c11-9d22-123456789abc',
        'default-workspace (session-15f025c2-4a8e-4c11-9d22-123456789abc)',
        lifeZh.lifeAutoScheduleShortSession,
      ),
    ).toBe('default-workspace')
    expect(
      formatFriendlySessionLabel(
        'session-15f025c2-4a8e-4c11-9d22-123456789abc',
        'session-15f025c2-4a8e-4c11-9d22-123456789abc',
        lifeZh.lifeAutoScheduleShortSession,
      ),
    ).toBe('对话 #15f025')

    render(
      <LifePane
        life={baseLife}
        body={baseBody}
        t={lifeT}
        disabled={false}
        canGenerate
        active
        run={vi.fn()}
        onLife={vi.fn(async () => {})}
        onConfigureAutoSchedule={vi.fn(async () => {})}
        onGenerate={vi.fn(async () => {})}
        removeLifeHistory={vi.fn(async () => {})}
        sessionOptions={[
          { id: 'session-15f025c2-4a8e-4c11-9d22-123456789abc', label: 'default-workspace (session-15f025c2-4a8e-4c11-9d22-123456789abc)', live: true },
          { id: 'session-99a011b2-4a8e-4c11-9d22-abcdef012345', label: 'session-99a011b2-4a8e-4c11-9d22-abcdef012345', live: true },
        ]}
      />,
    )

    const diaryCard = screen.getByRole('region', { name: lifeZh.lifeDiaryReview })
    expect(within(diaryCard).getByText('1 篇复盘')).toBeTruthy()
    expect(within(diaryCard).queryByText(lifeZh.lifeDiaryEmpty)).toBeNull()

    const sessionSelect = screen.getByLabelText(lifeZh.lifeAutoScheduleSession) as HTMLSelectElement
    const optionTexts = Array.from(sessionSelect.options).map(opt => opt.textContent)
    expect(optionTexts).toContain('default-workspace')
    expect(optionTexts).toContain('对话 #99a011')
    expect(optionTexts.join(' ')).not.toContain('session-15f025c2-4a8e')

    // Disabled save / add buttons expose explanatory title hints
    expect(screen.getByRole('button', { name: lifeZh.lifeSaveSettings }).getAttribute('title')).toBe(lifeZh.lifeModifyToSaveHint)
    fireEvent.click(screen.getByRole('button', { name: lifeZh.lifePromiseAdd }))
    expect(screen.getByRole('button', { name: lifeZh.lifePromiseAdd }).getAttribute('title')).toBe(lifeZh.lifePromiseInputRequiredHint)

    // Danger confirm modals avoid primary brand variant
    fireEvent.click(within(screen.getByRole('region', { name: lifeZh.lifePromises })).getByRole('button', { name: lifeZh.lifeRemove }))
    const promiseModal = screen.getByRole('dialog', { name: lifeZh.lifeRemovePromise })
    const promiseConfirm = within(promiseModal).getByRole('button', { name: lifeZh.lifeConfirmRemove })
    expect(promiseConfirm.getAttribute('data-variant')).not.toBe('primary')
    expect(promiseConfirm.className).toMatch(/dangerConfirmBtn/u)
  })

  it('renders compact HH:MM schedule rows, validates 24:00 end time, and uses distinct clear action labels', async () => {
    expect(formatScheduleHour(9.5)).toBe('09:30')
    expect(formatScheduleHour(24)).toBe('24:00')
    expect(parseScheduleHour('17:30', false)).toBe(17.5)
    expect(parseScheduleHour('24:00', true)).toBe(24)
    expect(parseScheduleHour('24:00', false)).toBeNull()

    const onLife = vi.fn(async () => {})
    const view = render(
      <SchedulePane
        active
        life={baseLife}
        t={lifeT}
        disabled={false}
        canGenerate
        currentDay="2026-12-08"
        run={(op, _queued, done) => { void op(new AbortController().signal).then(() => { done?.() }) }}
        onLife={onLife}
        onGenerate={vi.fn(async () => {})}
        readDayPlan={vi.fn(async () => null)}
      />,
    )

    expect(screen.queryByRole('button', { name: lifeZh.lifeReplanToday })).toBeNull()
    expect(screen.getByRole('button', { name: lifeZh.lifeReplanTomorrow })).toBeTruthy()
    expect(screen.getByRole('button', { name: lifeZh.lifeThink })).toBeTruthy()
    expect(screen.getByRole('button', { name: lifeZh.lifeEditSelectedPlan })).toBeTruthy()
    expect(screen.queryByRole('button', { name: lifeZh.lifeManualPlan })).toBeNull()

    expect(view.container.querySelectorAll('[class*="blockRow"]')).toHaveLength(2)
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: `${lifeZh.lifePlanStart} 1` }).value).toBe('08:00')
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: `${lifeZh.lifePlanEnd} 1` }).value).toBe('09:30')
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: `${lifeZh.lifePlanEnd} 2` }).value).toBe('24:00')

    const saveRoutineBtn = screen.getByRole('button', { name: lifeZh.lifeSaveSchedule })
    expect(saveRoutineBtn.getAttribute('title')).toBe(lifeZh.lifeScheduleModifyToSaveHint)

    fireEvent.change(screen.getByRole('textbox', { name: `${lifeZh.lifePlanStart} 1` }), { target: { value: 'invalid' } })
    expect(screen.getByRole('alert').textContent).toContain(lifeZh.lifeInvalidScheduleBlock)
    expect(saveRoutineBtn).toHaveProperty('disabled', true)

    fireEvent.change(screen.getByRole('textbox', { name: `${lifeZh.lifePlanStart} 1` }), { target: { value: '07:30' } })
    await act(async () => { fireEvent.click(saveRoutineBtn) })
    expect(onLife).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'schedule',
        blocks: [
          { start: 7.5, end: 9.5, text: '晨起梳理' },
          { start: 22.5, end: 24, text: '夜间放松' },
        ],
      }),
      expect.any(AbortSignal),
    )
  })

  it('collapses configured cycle settings by default, adds disabled button hints, formats card ref, and cleans jargon', () => {
    const bodyView = render(
      <BodyPane
        body={baseBody}
        t={lifeT}
        disabled={false}
        run={vi.fn()}
        onBody={vi.fn(async () => {})}
        onBodyAction={vi.fn(async () => {})}
        onMonthChange={vi.fn()}
      />,
    )
    expect(bodyView.container.querySelector('details')).toBeNull()
    const cycleBtn = screen.getByRole('button', { name: /生理周期设定/ })
    expect(cycleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button', { name: lifeZh.lifeSaveBody }).getAttribute('title')).toBe(lifeZh.lifeModifyToSaveHint)
    bodyView.unmount()

    const todoView = render(
      <PersonalTodos
        active
        t={t}
        actions={{
          available: () => true,
          list: vi.fn(async () => []),
          add: vi.fn(async () => {}),
          update: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        }}
      />,
    )
    expect(screen.getByRole('button', { name: zh.todoAdd }).getAttribute('title')).toBe(zh.todoInputRequiredHint)
    todoView.unmount()

    const entrySrc = readFileSync(resolve(__dirname, '../src/client/CompanionNavigation.tsx'), 'utf8')
    const entryCss = readFileSync(resolve(__dirname, '../src/client/MemoryEntry.module.css'), 'utf8')
    expect(entrySrc).toContain('className={css.homeTitleBar}')
    expect(entryCss).toMatch(/\.homeTitleBar\s*\{[^}]*display:\s*flex;[^}]*justify-content:\s*space-between;/su)

    const rec: MemoryRecord = {
      id: 'm-1' as MemoryId,
      factId: 'f-1' as MemoryId,
      category: 'user_fact',
      domain: 'study',
      text: '定积分换元注意上下限',
      bodyRef: 'cards/study/general/mistake--rec-1.md',
      scope: { kind: 'global' },
      source: { sessionId: 's-1' as SessionId, seqs: [1], detail: '学习记录', nature: 'reported' },
      createdAt: '2026-12-01T00:00:00Z',
      lastUsedAt: '2026-12-01T00:00:00Z',
      useCount: 1,
      status: 'active',
      approvedBy: 'direct',
    }
    const rowView = render(
      <ul>
        <MemoryRecordRow
          record={rec}
          ready
          draft={undefined}
          edit={vi.fn()}
          changeDraft={vi.fn()}
          cancelDraft={vi.fn()}
          t={t}
          correct={vi.fn(async () => ({}))}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={vi.fn(async () => ({}))}
        />
      </ul>,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.memoryDetails }))
    expect(rowView.container.textContent).toContain('关联卡片：mistake--rec-1')
    expect(rowView.container.textContent).not.toContain('files/cards/')
    rowView.unmount()

    // Status parity & jargon / legacy-brand cleanup
    expect(zh.active).toBe('生效中')
    expect(zh.statusActive).toBe('生效中')
    expect(zh.deleted).toBe('已遗忘')
    expect(zh.statusDeleted).toBe('已遗忘')
    expect(en.active).toBe(en.statusActive)
    expect(en.deleted).toBe(en.statusDeleted)

    const allLocaleValues = [...Object.values(zh), ...Object.values(en), ...Object.values(lifeZh), ...Object.values(lifeEn)].join('\n')
    expect(allLocaleValues).not.toContain('~/.dsh/avenlo/memory')
    expect(allLocaleValues).not.toContain('DeepSeek')
    expect(allLocaleValues).not.toContain('FSRS')
    expect(allLocaleValues).not.toContain('因果回滚')
    expect(allLocaleValues).not.toContain('槽位震荡冻结')
    expect(allLocaleValues).not.toContain('外部污点待审')
    expect(allLocaleValues).not.toContain('账本校验')
    expect(allLocaleValues).not.toContain('到期时间（ISO UTC')
    expect(allLocaleValues).not.toContain('files/cards/*.md')

    // 100% zh / en key parity
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(Object.keys(lifeZh).sort()).toEqual(Object.keys(lifeEn).sort())
  })

  it('renders procedural skill badges, steps, pitfall cues, and bi-temporal validity timestamps in MemoryRecordRow', () => {
    const skillRec: MemoryRecord = {
      id: 'rec-skill-1' as MemoryId,
      factId: 'fact-skill-1' as MemoryId,
      category: 'user_fact',
      domain: 'project',
      kind: 'experience',
      text: '处理锁冲突时先检查占用再重试',
      scope: { kind: 'global' },
      source: { sessionId: 's-1' as SessionId, seqs: [2], detail: '排错记录', nature: 'observed' },
      createdAt: '2026-12-01T00:00:00Z',
      lastUsedAt: '2026-12-02T00:00:00Z',
      validFrom: '2026-12-01T00:00:00Z',
      validTo: '2026-12-09T00:00:00Z',
      useCount: 3,
      status: 'active',
      approvedBy: 'direct',
      proceduralSkill: {
        goal: '安全解除文件锁冲突',
        applicability: '多任务并发写盘时',
        steps: ['先检查锁文件持有进程', '确认无活跃写入后再重试'],
        pitfallCues: ['不要直接强制删锁覆盖他人写入'],
        outcome: 'failure_recovery',
      },
    }
    const view = render(
      <ul>
        <MemoryRecordRow
          record={skillRec}
          ready
          draft={undefined}
          edit={vi.fn()}
          changeDraft={vi.fn()}
          cancelDraft={vi.fn()}
          t={t}
          correct={vi.fn(async () => ({}))}
          forget={vi.fn(async () => ({}))}
          changeScope={vi.fn(async () => ({}))}
          perform={vi.fn(async () => ({}))}
        />
      </ul>,
    )
    expect(view.container.textContent).toContain(zh.skillBadgeRecovery)
    fireEvent.click(screen.getByRole('button', { name: zh.memoryDetails }))
    expect(view.container.textContent).toContain('安全解除文件锁冲突')
    expect(view.container.textContent).toContain('先检查锁文件持有进程')
    expect(view.container.textContent).toContain('不要直接强制删锁覆盖他人写入')
    expect(view.container.textContent).toContain('生效于')
    expect(view.container.textContent).toContain('失效于')
    view.unmount()
  })

  it('localizes companion archetype preset name, description, and custom prompt via t() in en mode and preserves cross-locale matching', () => {
    const enT = ((key: MemoryKey, params?: Record<string, string | number>) => {
      let text: string = en[key]
      if (params !== undefined) {
        for (const [name, value] of Object.entries(params)) {
          text = text.replace(`{${name}}`, () => String(value))
        }
      }
      return text
    }) as Parameters<typeof CompanionSettings>[0]['t']

    let latestDrafts: CompanionEditDrafts = { identity: null, style: null, trait: '', traitEdit: null }
    function LocalizedHarness({ translator }: { translator: Parameters<typeof CompanionSettings>[0]['t'] }) {
      const [drafts, setDrafts] = useState<CompanionEditDrafts>({ identity: null, style: null, trait: '', traitEdit: null })
      latestDrafts = drafts
      return (
        <CompanionSettings
          persona={basePersona}
          current={baseCurrent}
          t={translator}
          ready
          drafts={drafts}
          setDrafts={setDrafts}
          onCommitted={vi.fn()}
          actions={{ savePersona: vi.fn(async () => basePersona) }}
        />
      )
    }

    const view = render(<LocalizedHarness translator={enT} />)
    const presetsGroup = screen.getByRole('group', { name: en.archetypeSectionTitle })
    const architectBtn = within(presetsGroup).getByRole('button', { name: new RegExp(en.archetypeArchitectName) })
    fireEvent.click(architectBtn)

    expect(architectBtn.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: en.personaName }).value).toBe(en.archetypeArchitectIdentityName)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: en.personaDescription }).value).toBe(en.archetypeArchitectDescription)
    expect(latestDrafts.style?.value.custom).toBe(en.archetypeArchitectCustomPrompt)
    expect(latestDrafts.identity?.value.name).not.toMatch(/[\u4e00-\u9fff]/u)
    expect(latestDrafts.identity?.value.description).not.toMatch(/[\u4e00-\u9fff]/u)
    expect(latestDrafts.style?.value.custom).not.toMatch(/[\u4e00-\u9fff]/u)

    // Switching back to zh keeps the English archetype draft matched without losing selection state
    view.rerender(<LocalizedHarness translator={t} />)
    const zhPresetsGroup = screen.getByRole('group', { name: zh.archetypeSectionTitle })
    const zhArchitectBtn = within(zhPresetsGroup).getByRole('button', { name: new RegExp(zh.archetypeArchitectName) })
    expect(zhArchitectBtn.getAttribute('aria-pressed')).toBe('true')
    view.unmount()
  })

  it('shows the growth/vitals overview section directly without nested disclosures on desktop and mobile viewports', () => {
    const originalMatchMedia = window.matchMedia
    try {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query === '(min-width: 640px)',
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })

      const desktopView = render(<CompanionLifeHero t={t} persona={basePersona} current={baseCurrent} />)
      const desktopGrowth = desktopView.container.querySelector<HTMLElement>('[data-avenlo-growth-details]')
      expect(desktopGrowth).not.toBeNull()
      expect(within(desktopGrowth!).getByRole('heading', { name: zh.heroGrowthProgressSummary, level: 3 })).toBeTruthy()
      expect(within(desktopGrowth!).getByRole('meter', { name: zh.heroVitalSatiety })).toBeTruthy()
      expect(desktopView.container.querySelectorAll('[aria-expanded]')).toHaveLength(0)
      expect(desktopView.container.querySelector('[data-expanded]')).toBeNull()
      desktopView.unmount()

      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })

      const mobileView = render(<CompanionLifeHero t={t} persona={basePersona} current={baseCurrent} />)
      const mobileGrowth = mobileView.container.querySelector<HTMLElement>('[data-avenlo-growth-details]')
      expect(mobileGrowth).not.toBeNull()
      expect(within(mobileGrowth!).getByRole('heading', { name: zh.heroGrowthProgressSummary, level: 3 })).toBeTruthy()
      expect(within(mobileGrowth!).getByRole('meter', { name: zh.heroVitalSatiety })).toBeTruthy()
      expect(mobileView.container.querySelectorAll('[aria-expanded]')).toHaveLength(0)
      expect(mobileView.container.querySelector('[data-expanded]')).toBeNull()
      mobileView.unmount()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('wraps CJK ambient location segments in nowrap spans and locks mobile/desktop hero polish CSS contracts', () => {
    const view = render(
      <CompanionLifeHero
        t={t}
        persona={basePersona}
        current={baseCurrent}
        moodReason="模拟状态随时间回落，非用户情绪推断"
        actions={{ actBody: vi.fn(async () => undefined) }}
        initialSnapshot={{
          name: '大肥鱼',
          silent: false,
          moodLabel: '平静',
          vitals: { hunger: 45, thirst: 29, sleepiness: 22, label: '状态平稳' },
          ambientNow: {
            simulated: true,
            activity: '晚间充电',
            location: '阳台绿植角',
            start: '20:00',
            end: '22:00',
            resting: 'awake',
            duePromises: [],
            timeline: [],
            summary: '晚间充电 · 阳台绿植角',
          },
          relationship: {
            stageId: 'acquaintance',
            stageLabel: '初识',
            toneHint: '',
            score: 10,
            progressPercent: 12,
            companionDays: 1,
            promisesKept: 0,
            milestones: [],
          },
          autoScheduleEnabled: false,
          diaryHour: 23,
          vibePreset: 'normal-buddy',
        }}
      />,
    )
    const activity = view.container.querySelector<HTMLElement>('p[class*="activity"]')!
    expect(activity.textContent).toBe('晚间充电 · 阳台绿植角')
    const seg = activity.querySelector<HTMLElement>('span[class*="ambientSeg"]')
    expect(seg?.textContent).toBe('· 阳台绿植角')
    expect(view.container.querySelector('[data-avenlo-mood-reason]')).toBeNull()
    view.unmount()

    const srcDir = resolve(__dirname, '../src/client')
    const entryCss = readFileSync(resolve(srcDir, 'MemoryEntry.module.css'), 'utf8')
    const heroCss = readFileSync(resolve(srcDir, 'CompanionLifeHero.module.css'), 'utf8')
    const lifestyleCss = readFileSync(resolve(srcDir, 'LifestylePanels.module.css'), 'utf8')

    expect(entryCss).toContain('.homeNavBar .homeHeaderActions > button { min-height: 34px; gap: 6px; font-size: 13px; font-weight: 500; white-space: nowrap; }')
    expect(entryCss).toContain('.refreshButton[data-spinning="true"] svg')
    expect(entryCss).toContain('border-radius: 999px;')
    expect(lifestyleCss).toContain(
      '.meter[data-percent] { grid-template-columns: min(5em, 32%) minmax(0, 1fr) 4.9ch; gap: 8px; font-size: 13px; }',
    )
    expect(heroCss).toContain('.lifeHero .growthSummary > svg { order: 1; }')
    expect(heroCss).toContain('.milestoneStrip { list-style: none; padding: 0; margin: 0; }')
    expect(heroCss).toContain('.ambientSeg { white-space: nowrap; }')
    expect(heroCss).toMatch(/\.nameRow \.mood\s*\{[^}]*font-size:\s*14px;[^}]*line-height:\s*1\.4;[^}]*font-weight:\s*500;/su)
  })
})
