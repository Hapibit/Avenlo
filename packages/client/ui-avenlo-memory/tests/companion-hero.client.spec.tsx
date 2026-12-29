// @vitest-environment jsdom
/** Track G: CompanionLifeHero first-screen dashboard, 3 mind items, one-stop controls, and mount RPC wiring. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { GrowthId } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { MemoryId, MemoryOwnerCommand, MemoryOwnerPlan } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  CompanionCapsuleDeck,
  CompanionCapsuleTrigger,
  type CompanionProactiveBudget,
} from '../src/client/CompanionCapsule.tsx'
import { COMPANION_TEACHING_STYLE_CHANGED_EVENT, CompanionLifeHero } from '../src/client/CompanionLifeHero.tsx'
import { CompanionPage, type CompanionPageProps } from '../src/client/CompanionPage.tsx'
import { unusedGlobalStandardProps } from './test-global-props.client.ts'
import { LifestylePanels } from '../src/client/LifestylePanels.tsx'
import { en, type MemoryKey, type NS, zh } from '../src/client/locales.ts'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import type {
  CompanionLifeHeroSnapshot,
  CompanionPageView,
  CompanionPetDigestItem,
  CompanionProactiveBudgetPatch,
  CompanionVibePreset,
  MemoryOwnerInjected,
  MemoryPageView,
} from '../src/client/types.ts'
import { lifestyleFixture } from './lifestyle-fixture.ts'

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const t: TranslateNS<typeof NS> = (key, params) => {
  let out: string = messages[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-25T20:00:00.000Z'))
})

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function buildHeroSnapshot(overrides?: Partial<CompanionLifeHeroSnapshot>): CompanionLifeHeroSnapshot {
  const now = Date.now()
  return {
    name: '大肥鱼',
    silent: false,
    moodLabel: '元气满满',
    vitals: {
      hunger: 0.2,
      thirst: 0.35,
      sleepiness: 0.15,
      label: '状态舒服',
    },
    ambientNow: {
      simulated: true,
      activity: '窝在书桌旁听雨',
      location: '窗边小窝',
      start: '20:00',
      end: '22:00',
      resting: 'awake',
      duePromises: [{ id: 'p-due-1', text: '周末一起复盘重构', targetDate: '2026-11-28' }],
      timeline: [],
      summary: '正捧着热茶陪你写代码，偶尔晃晃尾巴',
    },
    recentPetMoment: {
      kind: 'tail-slap',
      at: now - 120_000,
      expiresAt: now + 480_000,
      summary: '刚才连续被戳毛，一尾巴甩脸后正气呼呼背过身',
    },
    relationship: {
      stageId: 'partner',
      stageLabel: '并肩搭子',
      toneHint: '自然熟稔，偶尔打趣',
      score: 168,
      progressPercent: 64,
      nextStageLabel: '心照不宣',
      companionDays: 19,
      promisesKept: 4,
      milestones: [
        { id: 'm-1', title: '初次相遇', detail: '第一次开启陪伴对话', achieved: true, achievedAt: now - 86_400_000 * 18 },
        { id: 'm-2', title: '首次记录日常日记', detail: '留下第一篇夜晚日记', achieved: true, achievedAt: now - 86_400_000 * 10 },
        { id: 'm-3', title: '摸头哄消气达成和解', detail: '在甩尾赌气后被顺毛哄好', achieved: true },
        { id: 'm-4', title: '灵魂老友', detail: '达成最高阶长期默契', achieved: false },
      ],
    },
    autoScheduleEnabled: true,
    diaryHour: 23,
    vibePreset: 'normal-buddy',
    ...overrides,
  }
}

function buildPageOverview(): MemoryPageView & CompanionPageView {
  return {
    pending: [],
    approved: [
      {
        id: 'mem-1' as MemoryId,
        factId: 'mem-1' as MemoryId,
        category: 'user_fact',
        text: '偏爱无糖乌龙茶',
        createdAt: '2026-11-20T10:00:00.000Z',
        lastUsedAt: '2026-11-24T10:00:00.000Z',
        useCount: 2,
        status: 'active',
        approvedBy: 'owner',
        scope: { kind: 'global' },
        source: { sessionId: 'root-1' as SessionId, seqs: [2], detail: '对话记录', nature: 'reported' },
      },
    ],
    pendingTotal: 0,
    approvedTotal: 1,
    historyTotal: 0,
    evolutionTotal: 0,
    pendingPage: 0,
    approvedPage: 0,
    pendingPages: 1,
    approvedPages: 1,
    historyPage: 0,
    historyPages: 1,
    evolutionPage: 0,
    evolutionPages: 1,
    history: [],
    evolutions: [],
    recent: [],
    cautious: false,
    current: {
      persona: {
        name: '大肥鱼',
        description: '有自己脾气和温度的智能生命搭子',
        style: {
          length: 'normal',
          sass: 1,
          playfulness: 55,
          proactivity: 55,
          cute: 1,
          action: 1,
          swearLevel: 'off',
          swearWords: [],
          filler: true,
          selfMock: false,
          custom: '',
        },
      },
      silent: false,
      proactivity: 55,
      growthEnabled: true,
      growthPolicy: '',
      growth: [],
      mood: {
        label: '轻松',
        current: { energy: 0.8, warmth: 0.7, calm: 0.6 },
        updatedAt: 1,
        reason: '陪伴顺利',
        lastSource: null,
        simulated: true,
      },
    },
    persona: {
      name: '大肥鱼',
      description: '有自己脾气和温度的智能生命搭子',
      silent: false,
      growthEnabled: true,
      growth: [],
      style: {
        length: 'normal',
        sass: 1,
        playfulness: 55,
        proactivity: 55,
        cute: 1,
        action: 1,
        swearLevel: 'off',
        swearWords: [],
        filler: true,
        selfMock: false,
        custom: '',
      },
    },
  }
}

describe('Track G CompanionLifeHero & unified companion studio', () => {
  it('renders life hero dashboard at top of CompanionPage with 5-stage bond arc, 3 vitals, ambient summary, and 10m pet moment', async () => {
    const heroSnap = buildHeroSnapshot()
    const digestItems: readonly CompanionPetDigestItem[] = [
      {
        id: 'd-1',
        kind: 'habit',
        category: 'user_fact',
        text: '熬夜写码时爱喝冰乌龙',
        summary: '熬夜写码时爱喝冰乌龙',
        updatedAt: '2026-11-25T10:00:00Z',
      },
      {
        id: 'd-2',
        kind: 'topic',
        category: 'shared_experience',
        text: '正在打磨 Live2D 与甩尾交互',
        summary: '正在打磨 Live2D 与甩尾交互',
        updatedAt: '2026-11-25T12:00:00Z',
      },
      {
        id: 'd-3',
        kind: 'promise',
        category: 'shared_experience',
        text: '周末一起复盘重构',
        summary: '周末一起复盘重构',
        updatedAt: '2026-11-25T14:00:00Z',
      },
    ]
    let cueCount = 5
    const getLifeHeroSnapshot = vi.fn(async () => heroSnap)
    const getPetDigest = vi.fn(async () => digestItems)
    const getCueStatus = vi.fn(async () => ({ count: cueCount, shouldPrompt: cueCount > 0 }))
    const consolidateNow = vi.fn(async () => {
      cueCount = 0
      return {
        committed: [{ id: 'c-1', text: '记住新习惯', sourceRefs: ['root-main#3'] }],
        drafts: [{ id: 'dr-1', text: '待确认偏好', reason: 'cautious' }],
      }
    })
    const overview = buildPageOverview()

    const props: CompanionPageProps = {
      ...unusedGlobalStandardProps(),
      t,
      useResource: (() => ({ status: 'live', value: overview, failure: undefined })) as never,
      useSessions: select => select({
        ids: ['root-main' as SessionId],
        phase: 'ready',
        projectionsBySession: {},
        byId: {
          ['root-main' as SessionId]: {
            id: 'root-main' as SessionId,
            displayTitle: '主会话',
            updatedAt: 100,
            running: false,
            blank: false,
            retainedBy: { mainView: 1 },
          },
        },
      }),
      useWorkspaces: select => select({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
      prepareMemory: vi.fn(async (command: MemoryOwnerCommand): Promise<MemoryOwnerPlan> => ({
        id: 'plan-1', requiresConfirmation: false, summary: command.kind, command, before: [], after: [],
      })),
      commitMemory: vi.fn(async () => ({})),
      cancelMemory: vi.fn(async () => {}),
      companionActions: {
        savePersona: vi.fn(async () => overview.persona),
        setGrowthEnabled: vi.fn(async () => {}),
        addGrowth: vi.fn(async () => ({ id: 'g-1' as GrowthId, retained: true, evicted: [] })),
        editGrowth: vi.fn(async () => overview.persona),
        removeGrowth: vi.fn(async () => overview.persona),
        getLifeHeroSnapshot,
        getPetDigest,
        getCueStatus,
        consolidateNow,
      },
    }

    render(<CompanionPage {...props} />)

    const hero = await screen.findByRole('region', { name: zh.heroDashboardTitle })
    await waitFor(() => {
      expect(within(hero).getAllByText(/并肩搭子/u).length).toBeGreaterThan(0)
    })

    // The overview keeps the name, mood and daily activity together. Relationship details live in Growth.
    expect(within(hero).getByRole('heading', { name: '大肥鱼', level: 2 })).toBeTruthy()
    const profile = within(hero).getByRole('heading', { name: '大肥鱼', level: 2 }).closest('header')!
    expect(profile.textContent).not.toContain('相伴 19 天')
    expect(profile.textContent).not.toContain('兑现 4 项约定')
    expect(hero.textContent).not.toContain('[模拟]')
    expect(hero.querySelectorAll('details')).toHaveLength(0)
    expect(within(hero).queryByRole('meter')).toBeNull()
    expect(within(hero).queryByRole('switch')).toBeNull()
    expect(within(hero).queryByRole('button', { name: zh.heroConsolidateNowBtn })).toBeNull()
    const growthDetails = hero.querySelector<HTMLElement>('[data-avenlo-growth-details]')
    expect(growthDetails).not.toBeNull()
    const growthTrigger = within(growthDetails!).getByRole('button', { name: new RegExp(zh.heroGrowthProgressSummary) })
    expect(growthTrigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(growthTrigger)
    expect(growthTrigger.getAttribute('aria-expanded')).toBe('true')
    expect(within(growthDetails!).getByText('并肩搭子 相伴 19 天 兑现 4 项约定')).toBeTruthy()
    expect(within(growthDetails!).getByRole('progressbar', { name: zh.heroRelationshipProgressAria }).getAttribute('value')).toBe('64')
    expect(within(growthDetails!).getByText('摸头哄消气达成和解')).toBeTruthy()

    // 平静单行状态与心情 + 3 项单色微生理状态条（饱腹 80% / 解渴 65% / 精力 85%）
    expect(within(profile).getByText('正捧着热茶陪你写代码，偶尔晃晃尾巴')).toBeTruthy()
    expect(within(profile).getByText('刚才连续被戳毛，一尾巴甩脸后正气呼呼背过身')).toBeTruthy()
    expect(within(profile).getByText('元气满满')).toBeTruthy()
    expect(within(hero).getByRole('meter', { name: zh.heroVitalSatiety }).getAttribute('aria-valuenow')).toBe('80')
    expect(within(hero).getByRole('meter', { name: zh.heroVitalHydration }).getAttribute('aria-valuenow')).toBe('65')
    expect(within(hero).getByRole('meter', { name: zh.heroVitalEnergy }).getAttribute('aria-valuenow')).toBe('85')

    // 此刻心里挂念的 3 件事 + 线索徽章 + 一键立刻整理记住
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    expect(growthTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(within(hero).getByRole('heading', { name: zh.heroMindHeading, level: 3 })).toBeTruthy()
    expect(within(hero).getByText('5 条线索待整理')).toBeTruthy()
    expect(within(hero).getByText('熬夜写码时爱喝冰乌龙')).toBeTruthy()
    expect(within(hero).getByText('正在打磨 Live2D 与甩尾交互')).toBeTruthy()
    expect(within(hero).getByText('周末一起复盘重构')).toBeTruthy()

    await act(async () => {
      fireEvent.click(within(hero).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(consolidateNow).toHaveBeenCalledWith('root-main', 'manual', expect.any(AbortSignal))
    expect(within(hero).queryByText('5 条线索待整理')).toBeNull()
    expect(within(hero).getByText('已记住 1 条，1 条留待确认')).toBeTruthy()

    // 原有人设编辑卡片依然完整保留，且完整搭子页不再重复渲染旧 silentCard、重复心情彩虹条与重复身体感受卡片
    expect(screen.queryByRole('textbox', { name: zh.personaName })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: zh.silentTitle })).toBeNull()
    expect(screen.queryByRole('meter', { name: zh.energy })).toBeNull()
    expect(screen.queryByRole('meter', { name: zh.warmth })).toBeNull()
    expect(screen.queryByRole('meter', { name: zh.calm })).toBeNull()
    fireEvent.click(growthTrigger)
    expect(screen.getAllByRole('meter', { name: zh.hunger })).toHaveLength(1)
    expect(screen.getAllByRole('meter', { name: zh.thirst })).toHaveLength(1)
    expect(screen.getAllByRole('meter', { name: zh.sleepiness })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: zh.openCompanionSettings }))
    expect(await screen.findByRole('textbox', { name: zh.personaName })).toHaveProperty('value', '大肥鱼')
  })

  it('renders compact empty-mind hint, drives 4-tier vibe + proactive + voiceEnabled + hotkey + nightly silent dream switches without ambientSight', async () => {
    let proactiveEnabled = false
    let currentVibe: CompanionVibePreset = 'normal-buddy'
    let voiceEnabled = true
    let voiceHotkey = 'Alt+Space'
    const setVibePreset = vi.fn(async (_preset: CompanionVibePreset) => {})
    const setProactiveBudget = vi.fn(async (patch: CompanionProactiveBudgetPatch) => {
      if (patch.enabled !== undefined) proactiveEnabled = patch.enabled
      if (patch.vibePreset !== undefined) currentVibe = patch.vibePreset
      if (patch.voiceEnabled !== undefined) voiceEnabled = patch.voiceEnabled
      if (patch.voiceHotkey !== undefined) voiceHotkey = patch.voiceHotkey
      return {
        enabled: proactiveEnabled,
        vibePreset: currentVibe,
        voiceEnabled,
        voiceHotkey,
        dailyTurnsUsed: 1,
        dailyTokensUsed: 320,
        dailyMaxTurns: 3,
        dailyMaxTokens: 1500,
      }
    })
    const configureAutoSchedule = vi.fn(async (enabled: boolean, sessionId: string | null) => ({
      autoScheduleEnabled: enabled,
      autoScheduleSessionId: sessionId,
    }))

    // 验证已过期的 recentPetMoment 自动隐藏，且空挂念时仅渲染单行紧凑提示
    const expiredHero = buildHeroSnapshot({
      ambientNow: {
        simulated: true,
        activity: '自由休闲',
        location: '虚拟小屋',
        start: '20:00',
        end: '22:00',
        resting: 'awake',
        duePromises: [],
        timeline: [],
        summary: '自由休闲 · 虚拟小屋',
      },
      recentPetMoment: {
        kind: 'poke',
        at: Date.now() - 900_000,
        expiresAt: Date.now() - 1_000,
        summary: '早该过期的互动余韵',
      },
    })

    render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={expiredHero}
        sessionId={'session-live' as SessionId}
        actions={{
          setVibePreset,
          setProactiveBudget,
          configureAutoSchedule,
        }}
      />,
    )

    expect(screen.queryByText('早该过期的互动余韵')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    expect(screen.queryByText('桌面陪伴感知')).toBeNull()
    expect(screen.getByText(zh.heroMindEmpty)).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.heroConsolidateCompactBtn })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: zh.heroMindHeading, level: 3 })).toBeNull()

    // 4 档氛围必须为 <fieldset> 且支持左右方向键切换焦点
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const vibeGroup = screen.getByRole('group', { name: zh.capsuleVibeGroup })
    expect(vibeGroup.tagName).toBe('FIELDSET')
    const focusSilentBtn = within(vibeGroup).getByRole('button', { name: zh.capsuleVibeFocusSilent })
    const normalBtn = within(vibeGroup).getByRole('button', { name: zh.capsuleVibeNormalBuddy })
    const clingyBtn = within(vibeGroup).getByRole('button', { name: zh.capsuleVibeChattyClingy })
    expect(normalBtn.getAttribute('aria-pressed')).toBe('true')

    normalBtn.focus()
    fireEvent.keyDown(normalBtn, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(clingyBtn)

    await act(async () => {
      fireEvent.click(clingyBtn)
    })
    expect(setVibePreset).not.toHaveBeenCalled()
    expect(setProactiveBudget).toHaveBeenCalledWith({ vibePreset: 'chatty-clingy' }, expect.any(AbortSignal))
    expect(clingyBtn.getAttribute('aria-pressed')).toBe('true')

    // 开关 1：允许大肥鱼主动找我聊
    const proactiveSwitch = screen.getByRole('switch', { name: zh.capsuleProactiveToggle })
    expect(proactiveSwitch.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      fireEvent.click(proactiveSwitch)
    })
    expect(setProactiveBudget).toHaveBeenCalledWith(
      { enabled: true, vibePreset: 'chatty-clingy' },
      expect.any(AbortSignal),
    )
    expect(proactiveSwitch.getAttribute('aria-checked')).toBe('true')

    // 开关 2：主动说话与桌宠回复语音播报（默认开启，仅 focus-silent 下禁用）
    const voiceSwitch = screen.getByRole('switch', { name: zh.capsuleVoiceToggle })
    expect(voiceSwitch.getAttribute('aria-checked')).toBe('true')
    expect(voiceSwitch.hasAttribute('disabled')).toBe(false)
    await act(async () => {
      fireEvent.click(voiceSwitch)
    })
    expect(setProactiveBudget).toHaveBeenCalledWith({ voiceEnabled: false }, expect.any(AbortSignal))
    expect(voiceSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      fireEvent.click(focusSilentBtn)
    })
    expect(proactiveSwitch.hasAttribute('disabled')).toBe(true)
    expect(proactiveSwitch.getAttribute('aria-checked')).toBe('false')
    expect(voiceSwitch.hasAttribute('disabled')).toBe(true)
    expect(voiceSwitch.getAttribute('aria-checked')).toBe('false')

    // 开关 3：随时语音唤醒热键（默认 Alt+Space）
    expect(screen.getByText('Alt+Space')).toBeTruthy()
    const hotkeySwitch = screen.getByRole('switch', { name: zh.heroVoiceHotkeyTitle })
    expect(hotkeySwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(hotkeySwitch)
    })
    expect(setProactiveBudget).toHaveBeenCalledWith({ voiceHotkey: '' }, expect.any(AbortSignal))
    expect(hotkeySwitch.getAttribute('aria-checked')).toBe('false')

    // 开关 4：每晚静默写日记并整理记忆（默认开启 true，支持一键关闭 false 再重新开启）
    const dreamSwitch = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(dreamSwitch.getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      fireEvent.click(dreamSwitch)
    })
    expect(configureAutoSchedule).toHaveBeenCalledWith(false, null, expect.any(AbortSignal))
    expect(dreamSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      fireEvent.click(dreamSwitch)
    })
    expect(configureAutoSchedule).toHaveBeenLastCalledWith(true, 'session-live', expect.any(AbortSignal))
    expect(dreamSwitch.getAttribute('aria-checked')).toBe('true')

    // 校对中英文词典键 100% 对齐且无 span[aria-label]
    for (const key of Object.keys(zh) as MemoryKey[]) {
      expect(typeof en[key]).toBe('string')
      expect(en[key].length).toBeGreaterThan(0)
    }
    expect(document.querySelectorAll('span[aria-label]')).toHaveLength(0)
    cleanup()
    // Regression: slow click during `refreshToken` increment must NEVER lock buttons disabled,
    // and slow `getLifeHeroSnapshot` returning `'normal-buddy'` must NEVER clobber persisted `'chatty-clingy'`.
    let resolveDelayedVibe: (() => void) | undefined
    const slowHero = vi.fn(async () => buildHeroSnapshot({ vibePreset: 'normal-buddy' }))
    const slowBudget = vi.fn(async () => ({
      enabled: true,
      vibePreset: 'chatty-clingy' as const,
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
      dailyMaxTurns: 0,
      dailyMaxTokens: 0,
    }))
    const delayedSetBudget = vi.fn(
      () => new Promise<void>((resolve) => { resolveDelayedVibe = resolve }),
    )
    const { rerender } = render(
      <CompanionLifeHero
        t={t}
        sessionId={'session-race' as SessionId}
        refreshToken={0}
        actions={{
          getLifeHeroSnapshot: slowHero,
          getProactiveBudget: slowBudget,
          setVibePreset,
          setProactiveBudget: delayedSetBudget,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const raceGroup = screen.getByRole('group', { name: zh.capsuleVibeGroup })
    await waitFor(() => {
      expect(within(raceGroup).getByRole('button', { name: zh.capsuleVibeChattyClingy }).getAttribute('aria-pressed')).toBe('true')
    })

    const quietBtn = within(raceGroup).getByRole('button', { name: zh.capsuleVibeQuietCompanion })
    await act(async () => {
      fireEvent.click(quietBtn)
    })
    expect(quietBtn.hasAttribute('disabled')).toBe(true)

    // Trigger refreshToken change MID-FLIGHT (previous abort bug locked `busy=true` permanently!)
    rerender(
      <CompanionLifeHero
        t={t}
        sessionId={'session-race' as SessionId}
        refreshToken={1}
        actions={{
          getLifeHeroSnapshot: slowHero,
          getProactiveBudget: slowBudget,
          setVibePreset,
          setProactiveBudget: delayedSetBudget,
        }}
      />,
    )
    await act(async () => {
      resolveDelayedVibe?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(within(raceGroup).getByRole('button', { name: zh.capsuleVibeQuietCompanion }).hasAttribute('disabled')).toBe(false)
    })
    expect(within(raceGroup).getByRole('button', { name: zh.capsuleVibeQuietCompanion }).getAttribute('aria-pressed')).toBe('true')
  })

  it('wires getLifeHeroSnapshot, getProactiveSettings/setProactiveSettings (voiceEnabled + voiceHotkey), and consolidateNow without ambientSight, and renders slimmed CompanionCapsule', async () => {
    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
      { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
    ]
    const ctx = new Context()
    const snapshot = buildHeroSnapshot()
    const getLifeHeroSnapshot = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const setVibePreset = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const getCueStatus = vi.fn(async () => ({ ok: true as const, value: { count: 3, shouldPrompt: true } }))
    const consolidateNow = vi.fn(async () => ({
      ok: true as const,
      value: { committed: [{ id: 'm-new', text: 'Consolidated item', sourceRefs: ['s1#1'] }], drafts: [] },
    }))
    const setProactiveSettings = vi.fn(async (patch: Record<string, unknown>) => ({
      ok: true as const,
      value: {
        ok: true,
        enabled: true,
        vibePreset: 'quiet-companion',
        voiceEnabled: typeof patch.voiceEnabled === 'boolean' ? patch.voiceEnabled : true,
        voiceHotkey: typeof patch.voiceHotkey === 'string' ? patch.voiceHotkey : 'Alt+Space',
        dailyTurnsUsed: 1,
        dailyTokensUsed: 120,
        dailyMaxTurns: 3,
        dailyMaxTokens: 1500,
      },
    }))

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
      getCueStatus,
      consolidateNow,
    })
    ctx.provide('remote:avenloCompanion', {
      persona: vi.fn(),
      getLifeHeroSnapshot,
      setVibePreset,
      configureAutoSchedule: vi.fn(async (enabled: boolean, sessionId: string | null) => ({
        ok: true as const,
        value: { autoScheduleEnabled: enabled, autoScheduleSessionId: sessionId },
      })),
    } as never)
    ctx.provide('remote:avenloPet' as never, {
      setProactiveSettings,
      getProactiveSettings: vi.fn(async () => ({
        ok: true as const,
        value: {
          enabled: true,
          vibePreset: 'quiet-companion',
          voiceEnabled: false,
          voiceHotkey: 'Ctrl+Shift+V',
          dailyMaxTurns: 3,
          dailyMaxTokens: 1500,
        },
      })),
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class FakeResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new FakeResources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' },
        },
      } as never,
      () => null,
    )

    try {
      const fiber = ctx.plugin({ inject: [...inject], apply: inner => mountMemoryUi(inner, contributions) })
      await fiber
      const pageEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
      const injected = Reflect.apply(pageEntry!.inject!, undefined, []) as Partial<MemoryOwnerInjected>
      const sig = new AbortController().signal

      const heroRes = await injected.companionActions?.getLifeHeroSnapshot?.(sig, 'root-1')
      expect(heroRes?.name).toBe('大肥鱼')
      expect(heroRes?.relationship.stageId).toBe('partner')
      expect(getLifeHeroSnapshot).toHaveBeenCalledWith('root-1', sig)

      const budgetRes = await injected.companionActions?.getProactiveBudget?.(sig, 'root-1')
      expect(budgetRes).toMatchObject({
        enabled: true,
        vibePreset: 'quiet-companion',
        voiceEnabled: false,
        voiceHotkey: 'Ctrl+Shift+V',
      })

      await injected.companionActions?.setProactiveBudget?.({ voiceEnabled: true, voiceHotkey: 'Alt+Space' }, sig)
      expect(setProactiveSettings).toHaveBeenCalledWith({ voiceEnabled: true, voiceHotkey: 'Alt+Space' }, sig)
      expect(injected.companionActions?.setAmbientSight).toBeUndefined()

      const consolidated = await injected.companionActions?.consolidateNow?.('root-1' as SessionId, 'manual', sig)
      expect(consolidated?.committed).toHaveLength(1)
      expect(consolidateNow).toHaveBeenCalledWith('root-1', 'manual', sig)

      // Slimmed CompanionCapsuleTrigger & CompanionCapsuleDeck (no 桌面陪伴感知, has voiceEnabled switch)
      render(
        <>
          <CompanionCapsuleTrigger
            t={t}
            open={false}
            companionName="大肥鱼"
            moodValue="轻松"
            onToggle={() => {}}
          />
          <CompanionCapsuleDeck
            t={t}
            sessionId={'root-1' as SessionId}
            companionName="大肥鱼"
            moodValue="轻松"
            runtime={{
              readCapsuleStatus: async () => ({ proactive: budgetRes }),
              setProactiveSettings: async (patch, s) => injected.companionActions?.setProactiveBudget?.(patch, s),
            }}
          />
        </>,
      )
      const triggerBtn = screen.getByRole('button', { name: zh.trigger })
      expect(triggerBtn.textContent).toBe('大肥鱼')
      expect(triggerBtn.getAttribute('title')).toBe('大肥鱼 · 轻松')

      expect(screen.queryByRole('switch', { name: '桌面陪伴感知' })).toBeNull()
      const deckVoiceSwitch = screen.getByRole('switch', { name: zh.capsuleVoiceToggle })
      await waitFor(() => {
        expect(deckVoiceSwitch.getAttribute('aria-checked')).toBe('false')
      })
      await act(async () => {
        fireEvent.click(deckVoiceSwitch)
      })
      expect(setProactiveSettings).toHaveBeenLastCalledWith({ voiceEnabled: true }, expect.any(AbortSignal))
      expect(deckVoiceSwitch.getAttribute('aria-checked')).toBe('true')

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('renders diary and shared milestones as timeline cards in LifestylePanels without breaking journal edit flow', () => {
    const view = lifestyleFixture()
    view.life.diary = [
      { id: 'd-1', date: '2026-11-24', text: '一起解决了棘手的状态同步问题', moodLabel: '开心', source: 'manual', createdAt: Date.now() },
    ]
    const onLife = vi.fn(async () => {})
    render(
      <LifestylePanels
        tab="life"
        life={view.life}
        body={view.body}
        milestones={buildHeroSnapshot().relationship.milestones}
        loading={false}
        t={key => zh[key]}
        ready
        canGenerate={false}
        onLife={onLife}
        onBody={vi.fn(async () => {})}
        onBodyAction={vi.fn(async () => {})}
        onRefresh={vi.fn()}
      />,
    )

    const diaryCard = screen.getByRole('region', { name: zh.lifeDiaryReview })
    expect(within(diaryCard).getByText('一起解决了棘手的状态同步问题').closest('article')).toBeTruthy()

    const milestonesCard = screen.getByRole('region', { name: zh.lifeMilestonesTitle })
    expect(within(milestonesCard).getByText('3 / 4')).toBeTruthy()
    expect(within(milestonesCard).getByText('摸头哄消气达成和解')).toBeTruthy()
    expect(within(milestonesCard).getAllByText(zh.lifeMilestoneAchieved)).toHaveLength(3)
    expect(within(milestonesCard).getAllByText(zh.lifeMilestonePending)).toHaveLength(1)
  })

  it('passes null instead of historical non-live sessionOptions[0] when toggling auto-dream without an active live session', async () => {
    const configureAutoSchedule = vi.fn(async (enabled: boolean, sessionId: string | null) => ({
      autoScheduleEnabled: enabled,
      autoScheduleSessionId: sessionId,
    }))
    render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot({ autoScheduleEnabled: false })}
        sessionOptions={[
          { id: 'closed-history-root', label: '已关闭的历史会话', live: false },
        ]}
        actions={{ configureAutoSchedule }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const dreamSwitch = screen.getByRole('switch', { name: zh.heroAutoDreamToggle })
    expect(dreamSwitch.getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      fireEvent.click(dreamSwitch)
    })
    expect(configureAutoSchedule).toHaveBeenCalledWith(true, null, expect.any(AbortSignal))
    expect(dreamSwitch.getAttribute('aria-checked')).toBe('true')
  })

  it('trims hero settingSub hints to <=14 chars, runs quick body actions with inline feedback, and completes promises inline', async () => {
    const outcome = {
      action: 'comfort' as const,
      moodLabelBefore: '元气满满',
      moodLabelAfter: '暖呼呼',
      deltas: [{ key: 'oxytocin', label: '催产素', delta: 8 }],
      intimacyDelta: 2,
      saturated: false,
      reactionLine: '摇摇尾巴靠过来，心瞬间化开啦。',
    }
    const actBody = vi.fn(async () => outcome)
      .mockResolvedValueOnce(outcome)
      .mockResolvedValueOnce(undefined as never)
    const applyLife = vi.fn(async () => {})
    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        actions={{ actBody, applyLife }}
      />,
    )

    expect(screen.queryByText(/决定主动搭话、语音与打扰节奏/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const subTexts = Array.from(view.container.querySelectorAll('[class*="settingSub"]')).map(el => el.textContent?.trim() ?? '')
    expect(subTexts).toHaveLength(4)
    for (const sub of subTexts) {
      expect(sub.length).toBeGreaterThan(0)
      expect(sub.length).toBeLessThanOrEqual(14)
    }

    // 1. Quick body actions in Hero status bar render inline BodyActionOutcome + fallback on void
    const bodyGroup = screen.getByRole('group', { name: zh.lifeBodyActions })
    await act(async () => { fireEvent.click(within(bodyGroup).getByRole('button', { name: zh.lifeComfort })) })
    expect(actBody).toHaveBeenCalledWith('comfort', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), expect.any(AbortSignal))
    const outcomeBar = view.container.querySelector('[data-body-feedback="comfort"]')
    expect(outcomeBar?.getAttribute('aria-live')).toBe('polite')
    expect(outcomeBar?.textContent).toContain('元气满满 → 暖呼呼')
    expect(outcomeBar?.textContent).toContain('摇摇尾巴靠过来')
    expect(outcomeBar?.textContent).toContain('催产素 +8')
    expect(view.container.querySelector('[class*="statusLine"]')?.textContent).toContain('暖呼呼')

    await act(async () => { fireEvent.click(within(bodyGroup).getByRole('button', { name: zh.lifeCalm })) })
    const voidBar = view.container.querySelector('[data-body-feedback="void"]')
    expect(voidBar?.getAttribute('aria-live')).toBe('polite')
    expect(voidBar?.textContent).toContain(zh.lifeCalm)
    expect(voidBar?.textContent).toContain(zh.lifeSaved)

    // 2. Promise item in mindList exposes one-click 做到 -> calls applyLife with exact promise id and updates count
    const mindSection = view.container.querySelector('[data-avenlo-mind-list]')!
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    const doneBtn = within(mindSection as HTMLElement).getByRole('button', { name: zh.lifeMarkDone })
    await act(async () => { fireEvent.click(doneBtn) })
    expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-status', id: 'p-due-1', status: 'done' }, expect.any(AbortSignal))
    expect(within(mindSection as HTMLElement).queryByRole('button', { name: zh.lifeMarkDone })).toBeNull()
    expect(within(mindSection as HTMLElement).getByText(zh.lifeDone)).toBeTruthy()
    expect(view.container.textContent).toContain('兑现 5 项约定')
  })

  it('forwards optional BodyActionOutcome and handles legacy void responses in mountMemoryUi actBody', async () => {
    const ctx = new Context()
    const outcome = {
      action: 'comfort' as const,
      moodLabelBefore: '平静',
      moodLabelAfter: '安心',
      deltas: [{ key: 'endorphin', label: '内啡肽', delta: 6 }],
      intimacyDelta: 1,
      saturated: false,
      reactionLine: '轻轻点点头。',
    }
    const actBody = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: outcome })
      .mockResolvedValueOnce({ ok: true as const, value: undefined })

    const contributions: TypertRemoteContribution[] = []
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
    })
    ctx.provide('remote:avenloCompanion', {
      persona: vi.fn(),
      actBody,
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class FakeResources extends Service {
      constructor() { super(ctx, 'resources') }
      register = vi.fn(() => () => {})
    }
    new FakeResources()
    await ctx.plugin(SlotRegistry)
    ctx.slots.register(
      {
        name: 'root',
        children: {
          'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
          main: { kind: 'keyed', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' },
        },
      } as never,
      () => null,
    )

    try {
      const fiber = ctx.plugin({ inject: [...inject], apply: inner => mountMemoryUi(inner, contributions) })
      await fiber
      const pageEntry = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
      const injected = Reflect.apply(pageEntry!.inject!, undefined, []) as Partial<MemoryOwnerInjected>
      const sig = new AbortController().signal

      const first = await injected.companionActions?.actBody?.('comfort', '2026-11-26', sig)
      expect(first).toEqual(outcome)

      const second = await injected.companionActions?.actBody?.('calm', '2026-11-26', sig)
      expect(second).toBeUndefined()

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('prevents duplicate hero/capsule clicks synchronously via pendingRef locks and syncs silent when switching vibe preset', async () => {
    let resolveHeroVibe!: () => void
    const setVibePreset = vi.fn(async () => {})
    const setProactiveBudget = vi.fn(
      () => new Promise<Partial<CompanionProactiveBudget>>((resolve) => {
        resolveHeroVibe = () => {
          resolve({
            enabled: false,
            vibePreset: 'focus-silent',
            dailyMaxTurns: 3,
            dailyMaxTokens: 4000,
          })
        }
      }),
    )
    const initialSnapshot = buildHeroSnapshot({ silent: false, vibePreset: 'normal-buddy' })
    const heroView = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={initialSnapshot}
        actions={{
          getLifeHeroSnapshot: async () => initialSnapshot,
          getProactiveBudget: async () => ({
            enabled: true,
            vibePreset: 'normal-buddy',
            dailyMaxTurns: 3,
            dailyMaxTokens: 4000,
          }),
          setVibePreset,
          setProactiveBudget,
        }}
      />,
    )
    expect(heroView.container.querySelectorAll('details')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const silentPresetBtn = within(heroView.container).getByRole('button', { name: zh.capsuleVibeFocusSilent })
    const quietPresetBtn = within(heroView.container).getByRole('button', { name: zh.capsuleVibeQuietCompanion })
    // Rapid synchronous clicks before React re-renders busy=true must execute only the first request
    fireEvent.click(silentPresetBtn)
    fireEvent.click(quietPresetBtn)
    expect(setProactiveBudget).toHaveBeenCalledTimes(1)
    expect(setProactiveBudget).toHaveBeenCalledWith({ vibePreset: 'focus-silent' }, expect.any(AbortSignal))
    expect(setVibePreset).not.toHaveBeenCalled()

    await act(async () => {
      resolveHeroVibe()
    })
    // Choosing focus-silent links silent state to true immediately
    expect(heroView.container.querySelector('[data-state="silent"]')).toBeTruthy()
    expect(heroView.container.querySelector('[data-state="alive"]')).toBeNull()
    heroView.unmount()

    let resolveDeckConsolidate!: () => void
    const consolidateNow = vi.fn(() => new Promise<{
      committed: []
      drafts: []
    }>((resolve) => {
      resolveDeckConsolidate = () => { resolve({ committed: [], drafts: [] }) }
    }))
    render(
      <CompanionCapsuleDeck
        t={t}
        sessionId={'root-lock' as SessionId}
        companionName="大肥鱼"
        moodValue="平静"
        runtime={{
          readCapsuleStatus: async () => ({
            proactive: {
              enabled: true,
              vibePreset: 'normal-buddy',
              dailyMaxTurns: 3,
              dailyMaxTokens: 4000,
            },
            cueStatus: { count: 2, threshold: 6, shouldPrompt: true },
          }),
          consolidateNow,
        }}
      />,
    )
    const consolidateBtn = await screen.findByRole('button', { name: zh.capsuleConsolidateBtn })
    fireEvent.click(consolidateBtn)
    fireEvent.click(consolidateBtn)
    expect(consolidateNow).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveDeckConsolidate()
    })
  })

  it('automatically clears expired recentPetMoment status line when its expiresAt timer elapses', async () => {
    vi.useFakeTimers()
    const baseNow = new Date(2026, 10, 26, 12, 0, 0).getTime()
    vi.setSystemTime(baseNow)
    try {
      const snapshot = buildHeroSnapshot({
        recentPetMoment: {
          kind: 'petting',
          at: baseNow,
          expiresAt: baseNow + 10_000,
          summary: '刚刚被轻轻顺了顺尾巴',
        },
      })
      const view = render(<CompanionLifeHero t={t} initialSnapshot={snapshot} />)
      expect(view.container.querySelector('[class*="statusLine"]')?.textContent).toContain('刚刚被轻轻顺了顺尾巴')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(view.container.querySelector('[class*="statusLine"]')?.textContent).not.toContain('刚刚被轻轻顺了顺尾巴')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes the current activity and schedule together at a slot boundary without refreshing other panels', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 25, 17, 59, 59))
      const { ambientNow } = buildHeroSnapshot()
      const getLifeHeroSnapshot = vi.fn(async () => {
        const evening = new Date().getHours() >= 18
        const timeline = [
          { title: '在公园散步', start: '16:00', end: '18:00', active: !evening, kind: 'plan' as const },
          { title: '在家做饭', start: '18:00', end: '19:00', active: evening, kind: 'plan' as const },
        ]
        const current = timeline.find(item => item.active)!
        return buildHeroSnapshot({
          ambientNow: { ...ambientNow, ...current, activity: current.title, summary: current.title, timeline },
        })
      })
      const getPetDigest = vi.fn(async () => [])
      const view = render(<CompanionLifeHero t={t} actions={{ getLifeHeroSnapshot, getPetDigest }} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
      const current = () => screen.getByText(zh.heroRhythmNow).closest('li')?.textContent
      expect(current()).toContain('在公园散步')
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(current()).toContain('在家做饭')
      const header = screen.getByRole('heading', { level: 2, name: '大肥鱼' }).closest('header')!
      expect(header.textContent).toContain('在家做饭')
      expect(getLifeHeroSnapshot).toHaveBeenCalledTimes(2)
      expect(getPetDigest).toHaveBeenCalledTimes(1)
      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes companion vitals while the hero stays open', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(2026, 11, 25, 12, 0, 0))
      const initial = buildHeroSnapshot({
        vitals: { hunger: 0.45, thirst: 0.28, sleepiness: 0.74, label: '太困了' },
      })
      const refreshed = buildHeroSnapshot({
        vitals: { hunger: 0.2, thirst: 0.1, sleepiness: 0.5, label: '精神不错' },
      })
      let calls = 0
      const getLifeHeroSnapshot = vi.fn(async () => (++calls === 1 ? initial : refreshed))
      const view = render(<CompanionLifeHero t={t} actions={{ getLifeHeroSnapshot }} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const growthDetails = view.container.querySelector<HTMLElement>('[data-avenlo-growth-details]')!
      fireEvent.click(within(growthDetails).getByRole('button', { name: new RegExp(zh.heroGrowthProgressSummary) }))
      expect(screen.getByRole('meter', { name: zh.heroVitalSatiety }).getAttribute('aria-valuenow')).toBe('55')
      expect(screen.getByRole('meter', { name: zh.heroVitalHydration }).getAttribute('aria-valuenow')).toBe('72')
      expect(screen.getByRole('meter', { name: zh.heroVitalEnergy }).getAttribute('aria-valuenow')).toBe('26')
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(screen.getByRole('meter', { name: zh.heroVitalSatiety }).getAttribute('aria-valuenow')).toBe('80')
      expect(screen.getByRole('meter', { name: zh.heroVitalHydration }).getAttribute('aria-valuenow')).toBe('90')
      expect(screen.getByRole('meter', { name: zh.heroVitalEnergy }).getAttribute('aria-valuenow')).toBe('50')
      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('triggers quick diary and dayplan silent generation and opens lifestyle view from the companion hero', async () => {
    const generateSilently = vi.fn(async () => {})
    const onOpenLifestyle = vi.fn()

    render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        onOpenLifestyle={onOpenLifestyle}
        actions={{
          generateSilently,
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroDiaryLabel }))
    const diaryBtn = await screen.findByRole('button', { name: '写下第一篇日记' })
    await act(async () => {
      fireEvent.click(diaryBtn)
    })
    expect(generateSilently).toHaveBeenCalledWith('diary', expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u), expect.any(AbortSignal))
    expect(screen.getByRole('status').textContent).toContain(zh.heroWriteDiaryDone)

    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
    expect(screen.queryByRole('button', { name: zh.heroPlanTodayBtn })).toBeNull()
    expect(screen.queryByRole('button', { name: zh.lifeReplanToday })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmOpenSchedule }))
    expect(onOpenLifestyle).toHaveBeenCalledTimes(1)
  })

  it('merges ambient duePromises when getPetDigest returns [] and defaults missing relationship progress to 0%', async () => {
    const applyLife = vi.fn(async () => {})
    const getPetDigest = vi.fn(async () => [])
    const base = buildHeroSnapshot()
    const snapshotWithoutPct = structuredClone(base)
    delete (snapshotWithoutPct.relationship as { progressPercent?: number }).progressPercent
    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={snapshotWithoutPct}
        actions={{ applyLife, getPetDigest }}
      />,
    )

    expect(view.container.querySelector('progress')?.getAttribute('value')).toBe('0')
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    await waitFor(() => {
      expect(getPetDigest).toHaveBeenCalledTimes(1)
    })
    expect(within(view.container).getByText('周末一起复盘重构')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(view.container).getByRole('button', { name: zh.lifeMarkDone }))
    })
    expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-status', id: 'p-due-1', status: 'done' }, expect.any(AbortSignal))
  })

  it('isolates quick-task notice from Mind Digest and prevents busy quick-task wedging while another hero op is in flight', async () => {
    let resolveVibe!: () => void
    const setVibePreset = vi.fn(() => new Promise<void>((resolve) => { resolveVibe = resolve }))
    const generateSilently = vi.fn(async () => {})
    const consolidateNow = vi.fn(async () => ({
      committed: [{ id: 'c-1', text: '记住习惯', sourceRefs: ['root-main#1'] }],
      drafts: [],
    }))

    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        sessionId={'root-main' as SessionId}
        actions={{
          setVibePreset,
          generateSilently,
          consolidateNow,
        }}
      />,
    )

    // 1. Trigger a slow hero op (vibe switch), then synchronously click quick diary before re-render
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const quietBtn = within(screen.getByRole('group', { name: zh.capsuleVibeGroup }))
      .getByRole('button', { name: zh.capsuleVibeQuietCompanion })
    fireEvent.click(quietBtn)
    fireEvent.click(screen.getByRole('button', { name: zh.heroDiaryLabel }))
    const diaryBtn = screen.getByRole('button', { name: '写下第一篇日记' })
    fireEvent.click(diaryBtn)

    // Quick diary must NOT start and must NOT wedge quickTaskBusyKind to heroWriteDiaryBusy
    expect(generateSilently).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: zh.heroWriteDiaryBusy })).toBeNull()
    expect(screen.getByRole('button', { name: '写下第一篇日记' })).toBeTruthy()

    await act(async () => {
      resolveVibe()
    })
    expect(screen.getByRole('button', { name: '写下第一篇日记' }).hasAttribute('disabled')).toBe(false)

    // 2. Completing quick diary renders notice ONLY on the overview, never duplicated in Mind Digest
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '写下第一篇日记' }))
    })
    expect(screen.getAllByText(zh.heroWriteDiaryDone)).toHaveLength(1)
    const mindSection = view.container.querySelector<HTMLElement>('[data-avenlo-mind-list]')!
    expect(within(mindSection).queryByText(zh.heroWriteDiaryDone)).toBeNull()

    // 3. Completing consolidateNow renders notice ONLY in Mind Digest, without overwriting quickTaskNotice
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    const expectedConsolidate = zh.heroConsolidateDoneHint.replace('{committed}', '1').replace('{drafts}', '0')
    expect(within(mindSection).getByText(expectedConsolidate)).toBeTruthy()
    expect(screen.getAllByText(expectedConsolidate)).toHaveLength(1)
    expect(screen.getByText(zh.heroWriteDiaryDone)).toBeTruthy()
  })

  it('renders semantic vital levels, live rhythm strip from ambient timeline, and dynamic vibe descriptions', async () => {
    const onOpenLifestyle = vi.fn()
    const setVibePreset = vi.fn(async () => {})
    const baseSnapshot = buildHeroSnapshot()
    const snapshot = buildHeroSnapshot({
      vitals: {
        hunger: 0.72, // satiety 28% -> low
        thirst: 0.45, // hydration 55% -> mid
        sleepiness: 0.15, // energy 85% -> high
        label: '有点饿了',
      },
      ambientNow: {
        ...baseSnapshot.ambientNow,
        timeline: [
          { title: '晨间伸懒腰', start: '09:00', end: '10:00', kind: 'routine', active: false },
          { title: '窝在书桌旁听雨', location: '窗边小窝', start: '20:00', end: '22:00', kind: 'plan', active: true },
          { title: '准备睡前写日记', start: '22:30', end: '23:30', kind: 'rest', active: false },
        ],
      },
    })

    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={snapshot}
        onOpenLifestyle={onOpenLifestyle}
        actions={{ setVibePreset }}
      />,
    )

    // 1. Semantic vital levels
    fireEvent.click(screen.getByRole('button', { name: zh.heroGrowthProgressSummary }))
    expect(view.container.querySelector('[data-vital="satiety"]')?.getAttribute('data-level')).toBe('low')
    expect(view.container.querySelector('[data-vital="hydration"]')?.getAttribute('data-level')).toBe('mid')
    expect(view.container.querySelector('[data-vital="energy"]')?.getAttribute('data-level')).toBe('high')
    expect(view.container.querySelector('[class*="statusLine"]')?.getAttribute('data-has-moment')).toBe('true')

    expect(view.container.querySelector('[data-avenlo-rhythm-strip]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
    const rhythm = view.container.querySelector<HTMLElement>('[data-avenlo-rhythm-strip]')!
    expect(rhythm).toBeTruthy()
    expect(within(rhythm).getByText('窝在书桌旁听雨')).toBeTruthy()
    expect(within(rhythm).getByText(zh.heroRhythmNow).closest('li')?.getAttribute('aria-current')).toBe('time')
    expect(rhythm.querySelectorAll('li[aria-current="time"]')).toHaveLength(1)
    fireEvent.click(within(rhythm).getByRole('button', { name: zh.heroRhythmOpenSchedule }))
    expect(onOpenLifestyle).toHaveBeenCalledTimes(1)

    // 3. Dynamic vibe preset description updates when switching vibe preset
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    expect(view.container.querySelector('[data-avenlo-vibe-desc]')?.textContent).toBe(zh.capsuleVibeDescNormalBuddy)
    const chattyBtn = within(screen.getByRole('group', { name: zh.capsuleVibeGroup }))
      .getByRole('button', { name: zh.capsuleVibeChattyClingy })
    await act(async () => {
      fireEvent.click(chattyBtn)
    })
    expect(setVibePreset).toHaveBeenCalledWith('chatty-clingy', expect.any(AbortSignal))
    expect(view.container.querySelector('[data-avenlo-vibe-desc]')?.textContent).toBe(zh.capsuleVibeDescChattyClingy)

    // 4. CompanionCapsuleDeck also surfaces dynamic vibe description
    const deckView = render(
      <CompanionCapsuleDeck
        t={t}
        companionName="大肥鱼"
        moodValue="平静"
        silent={true}
      />,
    )
    expect(deckView.container.querySelector('[data-avenlo-vibe-desc]')?.textContent).toBe(zh.capsuleVibeDescFocusSilent)
  })

  it('keeps only the confirmed interaction mood visible across a refresh and releases the action', async () => {
    vi.useFakeTimers()
    try {
      let resolve!: (result: {
        action: 'annoy'
        moodLabelBefore: string
        moodLabelAfter: string
        deltas: readonly { readonly key: string; readonly label: string; readonly delta: number }[]
        intimacyDelta: number
        saturated: boolean
        reactionLine: string
      }) => void
      const actBody = vi.fn(() => new Promise<{
        action: 'annoy'
        moodLabelBefore: string
        moodLabelAfter: string
        deltas: readonly { readonly key: string; readonly label: string; readonly delta: number }[]
        intimacyDelta: number
        saturated: boolean
        reactionLine: string
      }>((done) => { resolve = done }))
      const snapshot = buildHeroSnapshot({ moodLabel: '平静' })
      const props = { t, initialSnapshot: snapshot, actions: { actBody } }
      const view = render(<CompanionLifeHero {...props} refreshToken={0} />)
      const button = screen.getByRole('button', { name: zh.lifeAnnoy })
      const header = within(button.closest('header')!)
      expect(header.getByText('平静')).toBeTruthy()
      fireEvent.click(button)
      expect(button.getAttribute('aria-busy')).toBe('true')
      await act(async () => {
        resolve({
          action: 'annoy',
          moodLabelBefore: '',
          moodLabelAfter: '不服气',
          deltas: [],
          intimacyDelta: 0,
          saturated: false,
          reactionLine: '我记住了',
        })
      })
      view.rerender(<CompanionLifeHero {...props} refreshToken={1} />)
      expect(button.hasAttribute('aria-busy')).toBe(false)
      expect(button).toHaveProperty('disabled', false)
      expect(header.getByText('不服气')).toBeTruthy()
      expect(header.queryByText('平静')).toBeNull()
      view.rerender(<CompanionLifeHero {...props} initialSnapshot={buildHeroSnapshot({ moodLabel: '安心' })} refreshToken={2} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(7000) })
      expect(header.getByText('安心')).toBeTruthy()
      expect(header.queryByText('我记住了')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears active body-action highlight when actBody fails and filters empty rhythm timeline slots without duplicate-key warnings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const actBody = vi.fn(async () => { throw new Error('service busy') })
      const baseSnapshot = buildHeroSnapshot()
      const duplicateAt = Date.now()
      const snapshot = buildHeroSnapshot({
        ambientNow: {
          ...baseSnapshot.ambientNow,
          timeline: [
            { title: '   ', start: '08:00', end: '09:00', kind: 'routine', active: false },
            { title: '[模拟] 午间发呆', start: '12:00', end: '13:00', kind: 'rest', active: true },
            { title: '[模拟] 午间发呆', start: '12:00', end: '13:00', kind: 'rest', active: false },
          ],
        },
        recentLearningHighlights: [
          { kind: 'aha', topic: '双指针', at: duplicateAt },
          { kind: 'explored', topic: '双指针', at: duplicateAt },
        ],
      })
      const view = render(
        <CompanionLifeHero
          t={t}
          initialSnapshot={snapshot}
          actions={{ actBody }}
        />,
      )

      // Blank timeline slot is filtered out; remaining 2 render cleanly with stripped prefix and unique keys
      fireEvent.click(screen.getByRole('button', { name: zh.heroRhythmHeading }))
      const rhythmSlots = view.container.querySelectorAll('[data-avenlo-rhythm-strip] li')
      expect(rhythmSlots).toHaveLength(2)

      // Duplicate learning highlights (same topic + timestamp) also render cleanly with unique keys
      fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
      expect(view.container.querySelectorAll('[data-avenlo-learning-highlights] li')).toHaveLength(2)

      const duplicateKeyWarnings = errorSpy.mock.calls.filter(args =>
        args.some(arg => typeof arg === 'string' && arg.includes('same key')),
      )
      expect(duplicateKeyWarnings).toHaveLength(0)

      // A failed action must clear the pending state.
      const comfortBtn = within(screen.getByRole('group', { name: zh.lifeBodyActions }))
        .getByRole('button', { name: zh.lifeComfort })
      await act(async () => {
        fireEvent.click(comfortBtn)
      })
      expect(comfortBtn.getAttribute('aria-busy')).toBeNull()
      expect(screen.getByRole('alert').textContent).toContain('service busy')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('renders co-learning highlight chips as clickable resume buttons and delegates teachingStyle switching', async () => {
    const setTeachingStyle = vi.fn(async () => {})
    const prefillSessionDraft = vi.fn(() => true)
    const snapshot = buildHeroSnapshot({
      teachingStyle: 'balanced',
      recentLearningHighlights: [
        { kind: 'aha', topic: '红黑树旋转', title: '实验台', at: Date.now() },
        { kind: 'confused', topic: '递归基线', at: Date.now() - 10_000 },
      ],
    })
    const view = render(
      <CompanionLifeHero
        t={t}
        sessionId={'session-resume-1' as SessionId}
        initialSnapshot={snapshot}
        actions={{ setTeachingStyle, prefillSessionDraft }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    const highlightSection = view.container.querySelector('[data-avenlo-learning-highlights]')
    expect(highlightSection).toBeTruthy()
    const highlightButtons = Array.from(highlightSection!.querySelectorAll('button'))
    expect(highlightButtons).toHaveLength(2)
    expect(highlightButtons[0]?.textContent).toContain('红黑树旋转')
    expect(highlightButtons[1]?.textContent).toContain('递归基线')

    await act(async () => {
      fireEvent.click(highlightButtons[1]!)
    })
    expect(prefillSessionDraft).toHaveBeenCalledTimes(1)
    expect(prefillSessionDraft).toHaveBeenCalledWith(
      'session-resume-1',
      zh.heroLearningDraftConfused.replace('{topic}', '递归基线'),
    )
    expect(within(highlightSection as HTMLElement).getByRole('status').textContent).toContain('递归基线')

    await act(async () => {
      fireEvent.click(highlightButtons[0]!)
    })
    expect(prefillSessionDraft).toHaveBeenCalledTimes(2)
    expect(prefillSessionDraft).toHaveBeenLastCalledWith(
      'session-resume-1',
      zh.heroLearningDraftAha.replace('{topic}', '红黑树旋转'),
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const teachingGroup = view.container.querySelector('[data-avenlo-teaching-style-group]')
    expect(teachingGroup).toBeTruthy()
    const styleButtons = Array.from(teachingGroup!.querySelectorAll('button'))
    expect(styleButtons).toHaveLength(4)

    const dispatchedStyles: string[] = []
    const onStyleChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ style?: string }>).detail
      if (typeof detail?.style === 'string') dispatchedStyles.push(detail.style)
    }
    window.addEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    try {
      await act(async () => {
        fireEvent.click(styleButtons[1]!)
      })
      expect(setTeachingStyle).toHaveBeenCalledTimes(1)
      expect(setTeachingStyle).toHaveBeenCalledWith('analogy-first', expect.any(AbortSignal))
      expect(dispatchedStyles).toEqual(['analogy-first'])
      expect(styleButtons[1]?.getAttribute('aria-pressed')).toBe('true')

      // External switch (e.g. ExplainWidgetCard) synchronizes CompanionLifeHero immediately without echoing setTeachingStyle
      await act(async () => {
        window.dispatchEvent(new CustomEvent(COMPANION_TEACHING_STYLE_CHANGED_EVENT, {
          detail: { style: 'hands-on-lab' },
        }))
      })
      expect(styleButtons[2]?.getAttribute('aria-pressed')).toBe('true')
      expect(styleButtons[1]?.getAttribute('aria-pressed')).toBe('false')
      expect(setTeachingStyle).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }
  })

  it('awaits async prefillSessionDraft results when resuming a co-learning highlight', async () => {
    const prefillSessionDraft = vi.fn(async () => true)
    const snapshot = buildHeroSnapshot({
      recentLearningHighlights: [
        { kind: 'confused', topic: '状态机转移', at: Date.now() },
      ],
    })
    const view = render(
      <CompanionLifeHero
        t={t}
        sessionId={'session-async-resume' as SessionId}
        initialSnapshot={snapshot}
        actions={{ prefillSessionDraft }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    const highlightSection = view.container.querySelector('[data-avenlo-learning-highlights]')!
    const btn = highlightSection.querySelector('button')!
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => {
      expect(within(highlightSection as HTMLElement).getByRole('status').textContent).toContain('状态机转移')
    })
    expect(prefillSessionDraft).toHaveBeenCalledTimes(1)
  })

  it('skips duplicate setProactiveSettings echo when receiving avenlo:proactive-settings-sync from pet-settings (Bug #5)', async () => {
    const ctx = new Context()
    try {
      const setProactiveSettings = vi.fn(async (patch: Record<string, unknown>) => ({
        ok: true as const,
        value: {
          ok: true,
          enabled: true,
          vibePreset: 'quiet-companion',
          voiceEnabled: typeof patch.voiceEnabled === 'boolean' ? patch.voiceEnabled : true,
          voiceHotkey: 'Alt+Space',
          dailyTurnsUsed: 0,
          dailyTokensUsed: 0,
          dailyMaxTurns: 3,
          dailyMaxTokens: 1500,
        },
      }))
      const setVibePreset = vi.fn(async () => ({ ok: true as const, value: undefined }))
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
        getCueStatus: vi.fn(async () => ({ ok: true as const, value: { count: 0, shouldPrompt: false } })),
        consolidateNow: vi.fn(),
      })
      ctx.provide('remote:avenloCompanion', {
        persona: vi.fn(),
        getLifeHeroSnapshot: vi.fn(async () => ({ ok: true as const, value: buildHeroSnapshot() })),
        setVibePreset,
      } as never)
      ctx.provide('remote:avenloPet' as never, {
        setProactiveSettings,
        getProactiveSettings: vi.fn(async () => ({
          ok: true as const,
          value: { enabled: true, vibePreset: 'quiet-companion', voiceEnabled: true, voiceHotkey: 'Alt+Space' },
        })),
      } as never)
      ctx.provide('locale', new LocaleRuntime(ctx))
      class FakeResources extends Service {
        constructor() { super(ctx, 'resources') }
        register = vi.fn(() => () => {})
      }
      new FakeResources()
      await ctx.plugin(SlotRegistry)
      ctx.slots.register(
        { name: 'root', children: { main: { kind: 'keyed', scope: 'root' } } } as never,
        () => null,
      )
      const fiber = ctx.plugin({
        inject: [...inject],
        apply: c => mountMemoryUi(c, [{ package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] }]),
      })
      await fiber

      const page = ctx.slots.entriesOfSlot('main').find(entry => entry.options.key === 'avenlo-companion')
      const injected = Reflect.apply(page!.inject!, undefined, []) as Partial<MemoryOwnerInjected>

      // External sync from Pet settings must NOT re-write stale voiceEnabled back to Host
      window.dispatchEvent(new CustomEvent('avenlo:proactive-settings-sync', {
        detail: { source: 'pet-settings', voiceEnabled: false },
      }))
      await Promise.resolve()
      expect(setProactiveSettings).not.toHaveBeenCalled()

      // Companion-initiated voice toggle still persists to Host
      await injected.companionActions?.setProactiveBudget?.({ voiceEnabled: true }, new AbortController().signal)
      expect(setProactiveSettings).toHaveBeenCalledTimes(1)
      expect(setProactiveSettings).toHaveBeenCalledWith({ voiceEnabled: true }, expect.any(AbortSignal))

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves real cue count and renders friendly skip reason when consolidateNow is skipped without output', async () => {
    const skippedConsolidate = vi.fn()
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'in-flight' })
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'parse-failed' })
      .mockResolvedValueOnce({
        committed: [{ id: 'c-real', text: '记住用户喜欢安静写码', sourceRefs: ['root-main#4'] }],
        drafts: [],
      })

    // 1. CompanionCapsuleDeck: skipped consolidation must NOT zero cueInfo and must show friendly Chinese notice
    const deckView = render(
      <CompanionCapsuleDeck
        t={t}
        sessionId={'root-cap' as SessionId}
        companionName="大肥鱼"
        moodValue="平静"
        runtime={{
          readCapsuleStatus: async () => ({
            cueStatus: { count: 5, shouldPrompt: true },
          }),
          consolidateNow: skippedConsolidate,
        }}
      />,
    )

    expect(await within(deckView.container).findByText('5 条线索待整理')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleConsolidateBtn }))
    })
    expect(within(deckView.container).getByText('5 条线索待整理')).toBeTruthy()
    expect(within(deckView.container).getByText(zh.digestSkipInFlight)).toBeTruthy()
    expect(within(deckView.container).queryByText(/in-flight/)).toBeNull()

    await act(async () => {
      fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleConsolidateBtn }))
    })
    expect(within(deckView.container).getByText('5 条线索待整理')).toBeTruthy()
    expect(within(deckView.container).getByText(zh.digestSkipParseFailed)).toBeTruthy()

    // Successful consolidation clears cue count and renders committed item
    await act(async () => {
      fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleConsolidateBtn }))
    })
    expect(within(deckView.container).queryByText('5 条线索待整理')).toBeNull()
    expect(within(deckView.container).getByText('记住用户喜欢安静写码')).toBeTruthy()
    deckView.unmount()

    // 2. CompanionLifeHero: skipped consolidation must NOT zero cueCount or report 「已记住 0 条」
    const heroConsolidate = vi.fn()
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'no-model' })
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'empty' })
      .mockResolvedValueOnce({
        committed: [{ id: 'c-hero', text: '记住偏好', sourceRefs: ['root-hero#2'] }],
        drafts: [],
      })

    const heroView = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        cueStatus={{ count: 4, shouldPrompt: true }}
        sessionId={'root-hero' as SessionId}
        actions={{ consolidateNow: heroConsolidate }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    expect(within(heroView.container).getByText('4 条线索待整理')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(heroView.container).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(within(heroView.container).getByText('4 条线索待整理')).toBeTruthy()
    expect(within(heroView.container).getByText(`暂未整理：${zh.digestSkipNoModel}`)).toBeTruthy()
    expect(within(heroView.container).queryByText(/已记住 0 条/)).toBeNull()

    await act(async () => {
      fireEvent.click(within(heroView.container).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(within(heroView.container).getByText('4 条线索待整理')).toBeTruthy()
    expect(within(heroView.container).getByText(`暂未整理：${zh.digestSkipEmpty}`)).toBeTruthy()

    await act(async () => {
      fireEvent.click(within(heroView.container).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(within(heroView.container).queryByText('4 条线索待整理')).toBeNull()
    expect(within(heroView.container).getByText('已记住 1 条，0 条留待确认')).toBeTruthy()
  })

  it('maps llm-failed and candidates-rejected skippedReason to friendly i18n messages without zeroing cue count', async () => {
    const skippedConsolidate = vi.fn()
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'llm-failed' })
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'candidates-rejected' })

    const deckView = render(
      <CompanionCapsuleDeck
        t={t}
        sessionId={'root-cap-skip' as SessionId}
        companionName="大肥鱼"
        moodValue="平静"
        runtime={{
          readCapsuleStatus: async () => ({
            cueStatus: { count: 6, shouldPrompt: true },
          }),
          consolidateNow: skippedConsolidate,
        }}
      />,
    )

    expect(await within(deckView.container).findByText('6 条线索待整理')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleConsolidateBtn }))
    })
    expect(within(deckView.container).getByText('6 条线索待整理')).toBeTruthy()
    expect(within(deckView.container).getByText(zh.digestSkipLlmFailed)).toBeTruthy()
    expect(within(deckView.container).queryByText(/llm-failed/)).toBeNull()

    await act(async () => {
      fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleConsolidateBtn }))
    })
    expect(within(deckView.container).getByText('6 条线索待整理')).toBeTruthy()
    expect(within(deckView.container).getByText(zh.digestSkipCandidatesRejected)).toBeTruthy()
    expect(within(deckView.container).queryByText(/candidates-rejected/)).toBeNull()
    deckView.unmount()

    const heroConsolidate = vi.fn()
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'llm-failed' })
      .mockResolvedValueOnce({ committed: [], drafts: [], skippedReason: 'candidates-rejected' })

    const heroView = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={buildHeroSnapshot()}
        cueStatus={{ count: 3, shouldPrompt: true }}
        sessionId={'root-hero-skip' as SessionId}
        actions={{ consolidateNow: heroConsolidate }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    expect(within(heroView.container).getByText('3 条线索待整理')).toBeTruthy()
    await act(async () => {
      fireEvent.click(within(heroView.container).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(within(heroView.container).getByText('3 条线索待整理')).toBeTruthy()
    expect(within(heroView.container).getByText(`暂未整理：${zh.digestSkipLlmFailed}`)).toBeTruthy()
    expect(within(heroView.container).queryByText(/已记住 0 条/)).toBeNull()

    await act(async () => {
      fireEvent.click(within(heroView.container).getByRole('button', { name: zh.heroConsolidateNowBtn }))
    })
    expect(within(heroView.container).getByText('3 条线索待整理')).toBeTruthy()
    expect(within(heroView.container).getByText(`暂未整理：${zh.digestSkipCandidatesRejected}`)).toBeTruthy()
    expect(within(heroView.container).queryByText(/已记住 0 条/)).toBeNull()
  })

  it('only renders promise completion for real duePromises, prunes optimistic state on refresh, and syncs focus-silent state', async () => {
    const applyLife = vi.fn(async () => {})
    const setVibePreset = vi.fn(async () => {})
    const getPetDigest = vi.fn(async (): Promise<readonly CompanionPetDigestItem[]> => [
      {
        id: 'mem-promise-digest',
        kind: 'promise',
        category: 'shared_experience',
        text: '记忆里的约定（非 companion duePromise）',
        summary: '记忆里的约定（非 companion duePromise）',
        updatedAt: '2026-11-28T10:00:00.000Z',
      },
      {
        id: 'promise-p-due-1',
        kind: 'promise',
        category: 'shared_experience',
        text: '周末一起复盘重构',
        summary: '周末一起复盘重构',
        updatedAt: '2026-11-28T10:05:00.000Z',
      },
    ])

    const baseSnapshot = buildHeroSnapshot()
    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={baseSnapshot}
        sessionId={'root-hero-promise' as SessionId}
        actions={{
          applyLife,
          setVibePreset,
          getPetDigest,
        }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    await waitFor(() => {
      expect(within(view.container).getByText('记忆里的约定（非 companion duePromise）')).toBeTruthy()
      expect(within(view.container).getByText('周末一起复盘重构')).toBeTruthy()
    })

    const doneButtons = within(view.container).getAllByRole('button', { name: zh.lifeMarkDone })
    expect(doneButtons).toHaveLength(1)

    await act(async () => {
      fireEvent.click(doneButtons[0]!)
    })
    expect(applyLife).toHaveBeenCalledTimes(1)
    expect(applyLife).toHaveBeenCalledWith({ kind: 'promise-status', id: 'p-due-1', status: 'done' }, expect.any(AbortSignal))
    expect(within(view.container).getByText(/兑现 5 项约定/)).toBeTruthy()

    const refreshedSnapshot = buildHeroSnapshot({
      ambientNow: {
        ...baseSnapshot.ambientNow,
        duePromises: [],
      },
      relationship: {
        ...baseSnapshot.relationship,
        promisesKept: 5,
      },
    })
    view.rerender(
      <CompanionLifeHero
        t={t}
        initialSnapshot={refreshedSnapshot}
        sessionId={'root-hero-promise' as SessionId}
        actions={{
          applyLife,
          setVibePreset,
          getPetDigest,
        }}
      />,
    )
    expect(within(view.container).getByText(/兑现 5 项约定/)).toBeTruthy()
    expect(within(view.container).queryByText(/兑现 6 项约定/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    await act(async () => {
      fireEvent.click(within(view.container).getByRole('button', { name: new RegExp(zh.capsuleVibeFocusSilent) }))
    })
    expect(view.container.querySelector('[data-state="silent"]')).toBeTruthy()

    await act(async () => {
      fireEvent.click(within(view.container).getByRole('button', { name: new RegExp(zh.capsuleVibeNormalBuddy) }))
    })
    expect(view.container.querySelector('[data-state="silent"]')).toBeNull()
    expect(view.container.querySelector('[data-state="alive"]')).toBeTruthy()
  })

  it('resumes learning highlights directly via item.sessionId even when activeSessionId is undefined and appends sourceDoc/graphFilePath context without auto-sending', async () => {
    const prefillSessionDraft = vi.fn(async () => true)
    const snapshot = buildHeroSnapshot({
      recentLearningHighlights: [
        {
          kind: 'confused',
          topic: '贝叶斯更新',
          title: '概率实验台',
          at: Date.now() - 10_000,
          sessionId: 'origin-session-42',
          graphFilePath: 'workspace/graphs/bayes-map.excalidraw',
          sourceDoc: { path: 'readings/probability-ch2.pdf', page: 18 },
        },
        {
          kind: 'explored',
          topic: '无会话锚点主题',
          at: Date.now() - 20_000,
        },
      ],
    })

    const view = render(
      <CompanionLifeHero
        t={t}
        initialSnapshot={snapshot}
        sessionOptions={[{ id: 'closed-history', label: '历史会话', live: false }]}
        actions={{ prefillSessionDraft }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: zh.heroUpdates }))
    const highlightSection = view.container.querySelector('[data-avenlo-learning-highlights]')!
    const buttons = Array.from(highlightSection.querySelectorAll('button'))
    expect(buttons).toHaveLength(2)
    expect(buttons[0]?.hasAttribute('disabled')).toBe(false)
    expect(buttons[1]?.hasAttribute('disabled')).toBe(true)

    await act(async () => {
      fireEvent.click(buttons[0]!)
    })
    expect(prefillSessionDraft).toHaveBeenCalledTimes(1)
    expect(prefillSessionDraft).toHaveBeenCalledWith(
      'origin-session-42',
      `${zh.heroLearningDraftConfused.replace('{topic}', '贝叶斯更新')}（上下文：参考资料《probability-ch2.pdf》第 18 页，关联图谱《bayes-map.excalidraw》）`,
    )
    await waitFor(() => {
      expect(within(highlightSection as HTMLElement).getByRole('status').textContent).toContain('贝叶斯更新')
    })
  })

  it('renders compact co-learning & style section inside CompanionCapsuleDeck with 4-tier teachingStyle bidirectional sync, explicit error banner, and 3 intent chips', async () => {
    const setTeachingStyle = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('network blip'))
    const prefillSessionDraft = vi.fn(async () => true)
    const onClosePopover = vi.fn()
    const onDataMutated = vi.fn()

    const view = render(
      <CompanionCapsuleDeck
        t={t}
        sessionId={'session-deck-study' as SessionId}
        companionName="大肥鱼"
        moodValue="专注"
        runtime={{
          readCapsuleStatus: async () => ({ teachingStyle: 'analogy-first' }),
          setTeachingStyle,
          prefillSessionDraft,
        }}
        onClosePopover={onClosePopover}
        onDataMutated={onDataMutated}
      />,
    )

    const teachingGroup = view.container.querySelector('[data-avenlo-capsule-teaching-style]')!
    const styleButtons = Array.from(teachingGroup.querySelectorAll('button'))
    expect(styleButtons).toHaveLength(4)

    await waitFor(() => {
      expect(styleButtons[1]?.getAttribute('aria-pressed')).toBe('true')
    })

    // Keyboard arrow navigation works on the 4-tier teachingStyle group
    styleButtons[1]!.focus()
    fireEvent.keyDown(styleButtons[1]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(styleButtons[2])

    // Click switches teachingStyle, calls runtime.setTeachingStyle, and broadcasts COMPANION_TEACHING_STYLE_CHANGED_EVENT
    const broadcasted: string[] = []
    const onStyleChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ style?: string }>).detail
      if (typeof detail?.style === 'string') broadcasted.push(detail.style)
    }
    window.addEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    try {
      await act(async () => {
        fireEvent.click(styleButtons[2]!)
      })
      expect(setTeachingStyle).toHaveBeenCalledTimes(1)
      expect(setTeachingStyle).toHaveBeenCalledWith('hands-on-lab', expect.any(AbortSignal))
      expect(styleButtons[2]?.getAttribute('aria-pressed')).toBe('true')
      expect(broadcasted).toEqual(['hands-on-lab'])

      // Failure surfaces explicit error alert while keeping the active style unchanged
      await act(async () => {
        fireEvent.click(styleButtons[3]!)
      })
      expect(setTeachingStyle).toHaveBeenCalledTimes(2)
      expect(styleButtons[2]?.getAttribute('aria-pressed')).toBe('true')
      expect(styleButtons[3]?.getAttribute('aria-pressed')).toBe('false')
      const teachingAlert = within(view.container).getByRole('alert')
      expect(teachingAlert.textContent).toContain('network blip')
      fireEvent.click(within(teachingAlert).getByRole('button', { name: zh.close }))
      expect(within(view.container).queryByRole('alert')).toBeNull()

      // External COMPANION_TEACHING_STYLE_CHANGED_EVENT updates active pill without echoing setTeachingStyle
      await act(async () => {
        window.dispatchEvent(new CustomEvent(COMPANION_TEACHING_STYLE_CHANGED_EVENT, {
          detail: { style: 'concise-direct' },
        }))
      })
      expect(styleButtons[3]?.getAttribute('aria-pressed')).toBe('true')
      expect(setTeachingStyle).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }

    // 2 quick study intent chips prefill draft without auto-sending and close popover
    const intentGroup = view.container.querySelector('[data-avenlo-capsule-study-intents]')!
    const intentButtons = Array.from(intentGroup.querySelectorAll('button'))
    expect(intentButtons.map(btn => btn.textContent)).toEqual([
      zh.capsuleIntentLab,
      zh.capsuleIntentGraph,
    ])

    await act(async () => {
      fireEvent.click(intentButtons[0]!)
    })
    expect(prefillSessionDraft).toHaveBeenLastCalledWith('session-deck-study', zh.capsuleIntentLabDraft)
    expect(onClosePopover).toHaveBeenCalledTimes(1)

    await act(async () => {
      fireEvent.click(intentButtons[1]!)
    })
    expect(prefillSessionDraft).toHaveBeenLastCalledWith('session-deck-study', zh.capsuleIntentGraphDraft)
    expect(onClosePopover).toHaveBeenCalledTimes(2)
  })

  it('clamps proactive switch under focus-silent, prefers single-path setProactiveSettings, and guards unmounted digest callbacks', async () => {
    const setVibePreset = vi.fn(async () => {})
    const setProactiveSettings = vi.fn(async (patch: CompanionProactiveBudgetPatch) => ({
      vibePreset: patch.vibePreset ?? ('normal-buddy' as const),
      voiceEnabled: patch.vibePreset !== 'focus-silent',
    }))
    let resolveApprove: (() => void) | undefined
    const approveDraft = vi.fn(() => new Promise<void>((resolve) => { resolveApprove = resolve }))
    const onDataMutated = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const deckView = render(
        <CompanionCapsuleDeck
          t={t}
          sessionId={'session-p1-12' as SessionId}
          companionName="大肥鱼"
          moodValue="平静"
          pendingDrafts={[{ id: 'draft-p1-12', text: '记住这条偏好', reason: 'test', createdAt: '2026-11-30T10:00:00Z' }]}
          runtime={{
            readCapsuleStatus: async () => ({
              proactive: { enabled: true, vibePreset: 'normal-buddy', voiceEnabled: true },
            }),
            setVibePreset,
            setProactiveSettings,
            approveDraft,
          }}
          onDataMutated={onDataMutated}
        />,
      )

      const deckProactive = within(deckView.container).getByRole('switch', { name: zh.capsuleProactiveToggle })
      await waitFor(() => {
        expect(deckProactive.getAttribute('aria-checked')).toBe('true')
      })

      await act(async () => {
        fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleVibeFocusSilent }))
      })
      expect(setProactiveSettings).toHaveBeenCalledWith({ vibePreset: 'focus-silent' }, expect.any(AbortSignal))
      expect(setVibePreset).not.toHaveBeenCalled()
      expect(deckProactive.hasAttribute('disabled')).toBe(true)
      expect(deckProactive.getAttribute('aria-checked')).toBe('false')

      await act(async () => {
        fireEvent.click(within(deckView.container).getByRole('button', { name: zh.capsuleVibeNormalBuddy }))
      })
      expect(deckProactive.hasAttribute('disabled')).toBe(false)
      expect(deckProactive.getAttribute('aria-checked')).toBe('true')

      const approveBtn = within(deckView.container).getByRole('button', { name: zh.digestApprove })
      fireEvent.click(approveBtn)
      expect(approveDraft).toHaveBeenCalledWith('draft-p1-12', expect.any(AbortSignal))
      const callsBeforeUnmount = onDataMutated.mock.calls.length
      deckView.unmount()
      await act(async () => {
        resolveApprove?.()
        await Promise.resolve()
      })
      expect(onDataMutated.mock.calls.length).toBe(callsBeforeUnmount)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('syncs external silent=true to proactiveChecked/disabled switches, refreshes via subscribeChanges, and dismisses friendly error alert', async () => {
    let pushChange: (() => void) | undefined
    let currentSilent = true
    const getProactiveBudget = vi.fn(async () => ({
      enabled: true,
      vibePreset: 'normal-buddy' as const,
      voiceEnabled: true,
    }))
    const actBody = vi.fn(async () => {
      throw new Error('Failed to fetch')
    })

    const overview = buildPageOverview()
    const view = render(
      <CompanionLifeHero
        t={t}
        persona={{ ...overview.persona, silent: true }}
        current={{ ...overview.current, silent: true }}
        initialSnapshot={buildHeroSnapshot({ silent: true, vibePreset: 'normal-buddy' })}
        actions={{
          getProactiveBudget,
          getLifeHeroSnapshot: async () => buildHeroSnapshot({
            silent: currentSilent,
            vibePreset: 'normal-buddy',
          }),
          actBody,
        }}
        subscribeChanges={(refresh) => {
          pushChange = refresh
        }}
      />,
    )

    await waitFor(() => {
      expect(getProactiveBudget).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    const proactiveSwitch = within(view.container).getByRole('switch', { name: zh.capsuleProactiveToggle })
    const voiceSwitch = within(view.container).getByRole('switch', { name: zh.capsuleVoiceToggle })
    expect(proactiveSwitch.getAttribute('aria-checked')).toBe('false')
    expect(proactiveSwitch.hasAttribute('disabled')).toBe(true)
    expect(voiceSwitch.getAttribute('aria-checked')).toBe('false')
    expect(voiceSwitch.hasAttribute('disabled')).toBe(true)
    expect(within(view.container).getByRole('button', { name: zh.capsuleVibeFocusSilent }).getAttribute('aria-pressed')).toBe('true')

    // External subscribeChanges push lifts silent state and re-hydrates switches
    currentSilent = false
    view.rerender(
      <CompanionLifeHero
        t={t}
        persona={{ ...overview.persona, silent: false }}
        current={{ ...overview.current, silent: false }}
        initialSnapshot={buildHeroSnapshot({ silent: false, vibePreset: 'normal-buddy' })}
        actions={{
          getProactiveBudget,
          getLifeHeroSnapshot: async () => buildHeroSnapshot({ silent: false, vibePreset: 'normal-buddy' }),
          actBody,
        }}
        subscribeChanges={(refresh) => {
          pushChange = refresh
        }}
      />,
    )
    act(() => { pushChange?.() })
    await waitFor(() => {
      expect(getProactiveBudget).toHaveBeenCalledTimes(2)
    })
    expect(proactiveSwitch.getAttribute('aria-checked')).toBe('true')
    expect(proactiveSwitch.hasAttribute('disabled')).toBe(false)

    // Raw transport error maps to localized message and can be dismissed
    await act(async () => {
      fireEvent.click(within(view.container).getByRole('button', { name: zh.lifeComfort }))
    })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain(zh.digestActionFailed)
    expect(alert.textContent).not.toContain('Failed to fetch')
    fireEvent.click(within(alert).getByRole('button', { name: zh.close }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('derives external silent mode at render time without latching budget.vibePreset to focus-silent in Hero and CapsuleDeck', async () => {
    // 1. CompanionLifeHero: starting with external silent=true and budget omitting vibePreset must NOT latch focus-silent
    const overview = buildPageOverview()
    const getProactiveBudget = vi.fn(async () => ({
      enabled: true,
      voiceEnabled: true,
    }))
    const heroView = render(
      <CompanionLifeHero
        t={t}
        persona={{ ...overview.persona, silent: true }}
        current={{ ...overview.current, silent: true }}
        actions={{ getProactiveBudget }}
      />,
    )
    await waitFor(() => { expect(getProactiveBudget).toHaveBeenCalledTimes(1) })
    fireEvent.click(screen.getByRole('button', { name: zh.heroPreferences }))
    expect(within(heroView.container).getByRole('button', { name: zh.capsuleVibeFocusSilent }).getAttribute('aria-pressed')).toBe('true')
    expect(within(heroView.container).getByRole('switch', { name: zh.capsuleProactiveToggle }).getAttribute('aria-checked')).toBe('false')

    // Turning external silent back to false immediately restores the user's real vibePreset without needing a refetch
    heroView.rerender(
      <CompanionLifeHero
        t={t}
        persona={{ ...overview.persona, silent: false }}
        current={{ ...overview.current, silent: false }}
        actions={{ getProactiveBudget }}
      />,
    )
    expect(heroView.container.querySelector('[data-state="alive"]')).toBeTruthy()
    expect(within(heroView.container).getByRole('button', { name: zh.capsuleVibeNormalBuddy }).getAttribute('aria-pressed')).toBe('true')
    expect(within(heroView.container).getByRole('switch', { name: zh.capsuleProactiveToggle }).getAttribute('aria-checked')).toBe('true')
    expect(within(heroView.container).getByRole('switch', { name: zh.capsuleVoiceToggle }).getAttribute('aria-checked')).toBe('true')
    heroView.unmount()

    // 2. CompanionCapsuleDeck: silent=true -> false immediately restores persisted chatty-clingy preset
    const readCapsuleStatus = vi.fn(async () => ({
      proactive: {
        enabled: true,
        vibePreset: 'chatty-clingy' as const,
        voiceEnabled: true,
      },
    }))
    const stableRuntime = { readCapsuleStatus }
    const deckView = render(
      <CompanionCapsuleDeck
        t={t}
        companionName="大肥鱼"
        moodValue="平静"
        silent={true}
        runtime={stableRuntime}
      />,
    )
    await waitFor(() => { expect(readCapsuleStatus).toHaveBeenCalledTimes(1) })
    expect(within(deckView.container).getByRole('button', { name: zh.capsuleVibeFocusSilent }).getAttribute('aria-pressed')).toBe('true')
    expect(within(deckView.container).getByRole('switch', { name: zh.capsuleProactiveToggle }).getAttribute('aria-checked')).toBe('false')

    deckView.rerender(
      <CompanionCapsuleDeck
        t={t}
        companionName="大肥鱼"
        moodValue="平静"
        silent={false}
        runtime={stableRuntime}
      />,
    )
    expect(within(deckView.container).getByRole('button', { name: zh.capsuleVibeChattyClingy }).getAttribute('aria-pressed')).toBe('true')
    expect(within(deckView.container).getByRole('switch', { name: zh.capsuleProactiveToggle }).getAttribute('aria-checked')).toBe('true')
    expect(within(deckView.container).getByRole('switch', { name: zh.capsuleVoiceToggle }).getAttribute('aria-checked')).toBe('true')
    expect(readCapsuleStatus).toHaveBeenCalledTimes(1)
  })
})

it('names cue and draft counts separately in the trigger badge tooltip when a breakdown is supplied', () => {
  render(
    <CompanionCapsuleTrigger
      t={t}
      open={false}
      badgeCount={3}
      badgeBreakdown={{ cues: 2, drafts: 1 }}
      onToggle={() => {}}
    />,
  )
  const trigger = screen.getByRole('button', { name: zh.trigger })
  expect(trigger.textContent).toContain('3')
  expect(within(trigger).getByTitle(t('capsuleBadgeBreakdownAria', { cues: 2, drafts: 1 }))).toBeTruthy()
})
