// @vitest-environment jsdom
/** 生活面板显式自主调度开关、主会话绑定、RPC 接线与既有控件兼容回归。 */
import { useEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BodyAction, BodyUpdate, CompanionLifestyleView, LifeCommand } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { CompanionLifestyle } from '../src/client/CompanionLifestyle.tsx'
import { lifeEn, lifeZh } from '../src/client/lifestyle-locales.ts'
import { type NS, zh } from '../src/client/locales.ts'
import { inject, mountMemoryUi } from '../src/client/mount.ts'
import type { MemoryOwnerInjected } from '../src/client/types.ts'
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
  vi.setSystemTime(new Date(2026, 10, 13, 12, 0, 0))
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeMockUseResource(
  data: CompanionLifestyleView,
  addresses: string[],
  listeners: Set<() => void>,
): Parameters<typeof CompanionLifestyle>[0]['useResource'] {
  return ((address: string) => {
    const [, setTick] = useState(0)
    useEffect(() => {
      const bump = () => { setTick(value => value + 1) }
      listeners.add(bump)
      return () => { listeners.delete(bump) }
    }, [])
    addresses.push(address)
    const parts = address.split('/')
    const month = parts[4] ?? '2026-11'
    return {
      status: 'live',
      value: {
        ...data,
        life: { ...data.life, settings: { ...data.life.settings } },
        body: { ...data.body, month },
      },
      failure: undefined,
    }
  }) as Parameters<typeof CompanionLifestyle>[0]['useResource']
}

function createUiFixture(initialSettings?: Partial<CompanionLifestyleView['life']['settings']>) {
  const data = lifestyleFixture()
  data.life.settings = { ...data.life.settings, ...initialSettings }
  data.life.diary = [
    { id: 'd-existing', date: '2026-11-12', text: '已有模拟日记记录', moodLabel: '平静', source: 'owner-ui', createdAt: 1 },
  ]
  const addresses: string[] = []
  const listeners = new Set<() => void>()
  const applyLife = vi.fn(async (_command: LifeCommand, _signal: AbortSignal) => {})
  const updateBody = vi.fn(async (_patch: BodyUpdate, _signal: AbortSignal) => {})
  const actBody = vi.fn(async (_action: BodyAction, _day: string, _signal: AbortSignal) => {})
  const generate = vi.fn(async () => {})
  const configureAutoSchedule = vi.fn(
    async (enabled: boolean, sessionId: string | null, _signal: AbortSignal) => {
      data.life.settings = {
        ...data.life.settings,
        autoScheduleEnabled: enabled,
        autoScheduleSessionId: sessionId,
      }
      for (const notify of listeners) notify()
      return { autoScheduleEnabled: enabled, autoScheduleSessionId: sessionId }
    },
  )
  const useResource = makeMockUseResource(data, addresses, listeners)

  return {
    data,
    addresses,
    applyLife,
    updateBody,
    actBody,
    generate,
    configureAutoSchedule,
    useResource,
    companionActions: {
      savePersona: vi.fn(),
      setGrowthEnabled: vi.fn(),
      addGrowth: vi.fn(),
      editGrowth: vi.fn(),
      removeGrowth: vi.fn(),
      applyLife,
      updateBody,
      actBody,
      generate,
      configureAutoSchedule,
    },
  }
}

describe('companion auto-schedule UI controls and RPC wiring', () => {
  it('renders enabled by default when autoScheduleEnabled is omitted, and renders manual-only when explicitly false', () => {
    const f = createUiFixture()
    const view = render(
      <CompanionLifestyle
        t={t}
        useResource={f.useResource}
        companionActions={f.companionActions}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))

    const settingsRegion = screen.getByRole('region', { name: zh.lifeSettingsTitle })
    expect(within(settingsRegion).getByText(zh.lifeAutoScheduleActiveBadge)).toBeTruthy()
    expect(within(settingsRegion).queryByText(zh.lifeManualOnly)).toBeNull()
    expect(within(settingsRegion).queryByText(zh.lifeNoSchedulerHint)).toBeNull()

    const autoSection = screen.getByRole('region', { name: zh.lifeAutoScheduleTitle })
    expect(autoSection.tagName).toBe('SECTION')

    const checkbox = within(autoSection).getByLabelText(zh.lifeAutoScheduleEnabled)
    expect(checkbox).toHaveProperty('type', 'checkbox')
    expect(checkbox).toHaveProperty('checked', true)
    expect(checkbox.closest('label')).not.toBeNull()

    const select = within(autoSection).getByLabelText(zh.lifeAutoScheduleSession)
    expect(select.tagName).toBe('SELECT')
    expect(select).toHaveProperty('value', '')
    expect(select.getAttribute('id')).toBeTruthy()

    const saveBtn = within(settingsRegion).getByRole('button', { name: zh.lifeSaveSettings })
    expect(saveBtn).toHaveProperty('disabled', true)

    // 未传服务端里程碑时不展示旧的本地 5 枚兜底里程碑
    expect(screen.queryByRole('region', { name: zh.lifeMilestonesTitle })).toBeNull()

    view.unmount()

    // 显式设为 false 时展示“仅手动”及已手动关闭提示（区分宿主无调度器），勾选开启后统一保存按钮可用
    const fOff = createUiFixture({ autoScheduleEnabled: false })
    render(
      <CompanionLifestyle
        t={t}
        useResource={fOff.useResource}
        companionActions={fOff.companionActions}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))

    const offSettings = screen.getByRole('region', { name: zh.lifeSettingsTitle })
    expect(within(offSettings).getByText(zh.lifeManualOnly)).toBeTruthy()
    expect(within(offSettings).getByText(zh.lifeAutoSchedulePausedHint)).toBeTruthy()
    expect(within(offSettings).queryByText(zh.lifeNoSchedulerHint)).toBeNull()

    const offAutoSection = screen.getByRole('region', { name: zh.lifeAutoScheduleTitle })
    const offCheckbox = within(offAutoSection).getByLabelText(zh.lifeAutoScheduleEnabled)
    const offSaveBtn = within(offSettings).getByRole('button', { name: zh.lifeSaveSettings })
    expect(offCheckbox).toHaveProperty('checked', false)
    expect(offSaveBtn).toHaveProperty('disabled', true)

    fireEvent.click(offCheckbox)
    expect(within(offAutoSection).queryByText(zh.lifeAutoScheduleNeedSession)).toBeNull()
    expect(offSaveBtn).toHaveProperty('disabled', false)
    expect(fOff.configureAutoSchedule).not.toHaveBeenCalled()

    // 中英文文案对齐
    for (const key of Object.keys(lifeZh) as (keyof typeof lifeZh)[]) {
      expect(typeof lifeEn[key]).toBe('string')
      expect(lifeEn[key].length).toBeGreaterThan(0)
    }
  })

  it('turns off default-enabled auto-scheduling to false, and re-enables with a selected root session cleanly', async () => {
    const f = createUiFixture()
    const currentRoot = 'root-session-a' as SessionId
    const options = [
      { id: 'root-session-a', label: '主对话 A' },
      { id: 'root-session-b', label: '主对话 B' },
    ]
    render(
      <CompanionLifestyle
        t={t}
        useResource={f.useResource}
        actionSessionId={currentRoot}
        sessionOptions={options}
        companionActions={f.companionActions}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))

    const settingsRegion = screen.getByRole('region', { name: zh.lifeSettingsTitle })
    const autoSection = screen.getByRole('region', { name: zh.lifeAutoScheduleTitle })
    const checkbox = within(autoSection).getByLabelText(zh.lifeAutoScheduleEnabled)
    const select = within(autoSection).getByLabelText(zh.lifeAutoScheduleSession)
    const saveBtn = within(settingsRegion).getByRole('button', { name: zh.lifeSaveSettings })

    // 1. 缺省默认开启 true，一键取消勾选保存显式关闭 false
    expect(checkbox).toHaveProperty('checked', true)
    fireEvent.click(checkbox)
    expect(checkbox).toHaveProperty('checked', false)
    expect(saveBtn).toHaveProperty('disabled', false)

    await act(async () => {
      fireEvent.click(saveBtn)
    })
    expect(f.configureAutoSchedule).toHaveBeenCalledWith(false, null, expect.any(AbortSignal))
    expect(screen.getByRole('status').textContent).toContain(zh.lifeSaved)
    expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')

    expect(within(settingsRegion).getByText(zh.lifeManualOnly)).toBeTruthy()

    // 2. 重新开启自动带入当前主会话，用户切换至另一个存活主会话并保存
    fireEvent.click(within(autoSection).getByLabelText(zh.lifeAutoScheduleEnabled))
    expect(select).toHaveProperty('value', 'root-session-a')
    fireEvent.change(select, { target: { value: 'root-session-b' } })
    expect(select).toHaveProperty('value', 'root-session-b')

    await act(async () => {
      fireEvent.click(within(settingsRegion).getByRole('button', { name: zh.lifeSaveSettings }))
    })
    expect(f.configureAutoSchedule).toHaveBeenLastCalledWith(true, 'root-session-b', expect.any(AbortSignal))
    expect(f.addresses.at(-1)).toBe('dsh-resource://avenlolifestyle/2026-11-13/2026-11/0')
    expect(within(settingsRegion).getByText(zh.lifeAutoScheduleActiveBadge)).toBeTruthy()
    expect(within(settingsRegion).queryByText(zh.lifeManualOnly)).toBeNull()
    expect(within(settingsRegion).queryByText('按设定时间自动生成')).toBeNull()
  })

  it('preserves all existing body, diary, promise, settings, and routine controls alongside auto-scheduling', async () => {
    const f = createUiFixture()
    const rootId = 'active-root' as SessionId
    render(
      <CompanionLifestyle
        t={t}
        useResource={f.useResource}
        actionSessionId={rootId}
        companionActions={f.companionActions}
      />,
    )

    // 身体页签既有控件
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeBodyNow }))
    expect(screen.getByRole('meter', { name: zh.lifeHunger }).getAttribute('aria-valuenow')).toBe('65')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifeComfort }))
    })
    expect(f.actBody).toHaveBeenCalledWith('comfort', '2026-11-13', expect.any(AbortSignal))

    // 日记 · 复盘页签既有控件
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))
    expect(screen.getByText('已有模拟日记记录')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.lifeOpenWriter }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifeGenerateDiary }))
    })
    expect(f.generate).toHaveBeenCalledWith(rootId, 'diary', '2026-11-13', expect.any(AbortSignal))

    fireEvent.click(screen.getByRole('button', { name: zh.lifePromiseAdd }))
    fireEvent.change(screen.getByRole('textbox', { name: zh.lifePromiseText }), { target: { value: '周末整理书架' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifePromiseAdd }))
    })
    expect(f.applyLife).toHaveBeenCalledWith({ kind: 'promise', text: '周末整理书架' }, expect.any(AbortSignal))

    fireEvent.change(screen.getByRole('spinbutton', { name: zh.lifeDiaryHour }), { target: { value: '21' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifeSaveSettings }))
    })
    expect(f.applyLife).toHaveBeenCalledWith({ kind: 'settings', settings: { diaryHour: 21 } }, expect.any(AbortSignal))

    // 作息页签既有控件
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeRoutine }))
    expect(screen.getByRole('textbox', { name: zh.lifeScheduleNote })).toHaveProperty('value', '合成作息')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.lifeThink }))
    })
    expect(f.generate).toHaveBeenLastCalledWith(rootId, 'schedule', '2026-11-13', expect.any(AbortSignal))
  })

  it('wires configureAutoSchedule in mountMemoryUi to remote.avenloCompanion and propagates errors', async () => {
    const contributions: TypertRemoteContribution[] = [
      { package: '@deepseek-ai/dsh-avenlo-memory', descriptors: [] },
      { package: '@deepseek-ai/dsh-avenlo-companion', descriptors: [] },
    ]
    const ctx = new Context()
    let shouldFail = false
    const configureAutoSchedule = vi.fn(async (enabled: boolean, sessionId: string | null) => (
      shouldFail
        ? { ok: false as const, error: new RemoteError('gateway/internal', '非存活根会话', {}) }
        : { ok: true as const, value: { autoScheduleEnabled: enabled, autoScheduleSessionId: sessionId } }
    ))
    ctx.provide('sessions', {
      list: {
        getSnapshot: () => ({
          byId: {
            'root-a': { id: 'root-a', displayTitle: '主对话 A', updatedAt: 10 },
            'root-b': { id: 'root-b', displayTitle: '主对话 B', updatedAt: 20 },
            'sub-1': { id: 'sub-1', displayTitle: '子任务', parentId: 'root-b', origin: 'subagent', updatedAt: 30 },
          },
        }),
      },
      binding: vi.fn(() => ({ session: { prompt: vi.fn(), getSnapshot: () => ({ subagent: null }) } })),
      subagentAddress: vi.fn(),
    } as never)
    class FakeRemote extends Service {
      constructor() {
        super(ctx, 'remote')
      }
      async $mount() {
        return async () => {}
      }
    }
    new FakeRemote()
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
      configureAutoSchedule,
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    class FakeResources extends Service {
      constructor() {
        super(ctx, 'resources')
      }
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
      const injectFn: unknown = pageEntry?.inject
      if (typeof injectFn !== 'function') throw new Error('missing main slot inject')
      const injectedRaw: unknown = Reflect.apply(injectFn, undefined, [])
      const injected = (
        typeof injectedRaw === 'object' && injectedRaw !== null
          ? injectedRaw
          : {}
      ) as Partial<MemoryOwnerInjected>
      const action = injected.companionActions?.configureAutoSchedule
      if (action === undefined) throw new Error('missing configureAutoSchedule on companionActions')

      const reqSignal = new AbortController().signal
      const result = await action(true, 'root-1', reqSignal)
      expect(result).toEqual({ autoScheduleEnabled: true, autoScheduleSessionId: 'root-1' })
      expect(configureAutoSchedule).toHaveBeenCalledWith(true, 'root-1', reqSignal)

      shouldFail = true
      await expect(action(true, 'dead-root', reqSignal)).rejects.toThrow('非存活根会话')

      // 验证生产形 sessions.list.getSnapshot() 可枚举多个主会话并过滤子任务会话
      expect(injected.companionActions?.listRootSessions?.()).toEqual([
        { id: 'root-b', label: '主对话 B (root-b)' },
        { id: 'root-a', label: '主对话 A (root-a)' },
      ])
      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps dead historical sessions unselected and disables session <select> when auto-schedule is off', async () => {
    expect(lifeEn.lifeAutoScheduleNoSession).toBe('Auto-select active main conversation')
    const f = createUiFixture({ autoScheduleEnabled: false, autoScheduleSessionId: null })
    render(
      <CompanionLifestyle
        t={t}
        useResource={f.useResource}
        sessionOptions={[
          { id: 'dead-history-1', label: '关闭的历史会话', live: false },
          { id: 'live-root-1', label: '活跃主对话', live: true },
        ]}
        companionActions={f.companionActions}
      />,
    )
    fireEvent.click(screen.getByRole('tab', { name: zh.lifeDiaryReview }))

    const autoSection = screen.getByRole('region', { name: zh.lifeAutoScheduleTitle })
    const checkbox = within(autoSection).getByLabelText(zh.lifeAutoScheduleEnabled)
    const select = within(autoSection).getByLabelText(zh.lifeAutoScheduleSession)
    expect(select).toHaveProperty('disabled', true)
    expect(within(select).queryByText('关闭的历史会话')).toBeNull()
    expect(within(select).getByText('活跃主对话')).toBeTruthy()

    // 没有活跃 actionSessionId 时勾选启用保留空值（自动选择当前活跃对话 -> null）
    fireEvent.click(checkbox)
    expect(select).toHaveProperty('disabled', false)
    expect(select).toHaveProperty('value', '')

    await act(async () => {
      fireEvent.click(within(screen.getByRole('region', { name: zh.lifeSettingsTitle })).getByRole('button', { name: zh.lifeSaveSettings }))
    })
    expect(f.configureAutoSchedule).toHaveBeenCalledWith(true, null, expect.any(AbortSignal))
  })
})
