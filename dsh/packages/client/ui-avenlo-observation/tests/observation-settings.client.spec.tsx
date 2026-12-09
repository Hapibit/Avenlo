// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import practiceRemote from '@deepseek-ai/dsh-avenlo-practice/remote'
import type { ObservationSettingsView, ObservationUiStatus } from '@deepseek-ai/dsh-avenlo-observation/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OBSERVATION_SETTINGS_SECTION_ID,
  OBSERVATION_SETTINGS_SECTION_ORDER,
  ObservationCapsule,
  ObservationSettingsPage,
  en,
  zh,
  type ObservationCapsuleInjected,
  type ObservationSettingsInjected,
  type ObservationUiKey,
} from '../src/client/index.ts'
import * as observationUi from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type SettingsProps = ComponentProps<typeof ObservationSettingsPage>
type CapsuleProps = ComponentProps<typeof ObservationCapsule>

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, unknown>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function createPushStream(initial: ObservationUiStatus): RemoteStreamHandle<ObservationUiStatus, never> {
  let yielded = false
  return {
    send(_item: never): void {},
    end(): void {},
    dispose(): void {},
    async *[Symbol.asyncIterator]() {
      if (!yielded) {
        yielded = true
        yield initial
      }
    },
  }
}

function assertSettingsInjected(value: unknown): asserts value is ObservationSettingsInjected {
  assert(typeof value === 'object' && value !== null)
  assert('getSettings' in value && typeof value.getSettings === 'function')
  assert('setControlEnabled' in value && typeof value.setControlEnabled === 'function')
  assert('revokeAllGlobal' in value && typeof value.revokeAllGlobal === 'function')
}

function assertCapsuleInjected(value: unknown): asserts value is ObservationCapsuleInjected {
  assert(typeof value === 'object' && value !== null)
  assert('status' in value && typeof value.status === 'function')
  assert('watch' in value && typeof value.watch === 'function')
  assert('revoke' in value && typeof value.revoke === 'function')
}

describe('ObservationSettingsPage & settings.section mount integration', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      root = undefined
    }
    container.remove()
  })

  it('registers avenlo-observation (order 48) in settings.section as Computer Control and keeps ObservationCapsule hidden when only ambientEnabled is true', async () => {
    const ctx = new Context()
    const idleStatus: ObservationUiStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
    }
    const baseSettings: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }

    const getSettingsMock = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({
      ok: true,
      value: baseSettings,
    }))
    const setControlMock = vi.fn(async (enabled: boolean): Promise<RemoteResult<ObservationSettingsView>> => ({
      ok: true,
      value: { ...baseSettings, enableControl: enabled },
    }))
    const setAmbientMock = vi.fn(async (enabled: boolean): Promise<RemoteResult<ObservationUiStatus>> => ({
      ok: true,
      value: { ...idleStatus, ambientEnabled: enabled, ambientPaused: !enabled },
    }))
    const revokeAllGlobalMock = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({
      ok: true,
      value: baseSettings,
    }))

    class AvenloObservationNamespace extends Service {
      readonly status = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idleStatus }))
      readonly watch = vi.fn(() => createPushStream(idleStatus))
      readonly revoke = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idleStatus }))
      readonly getSettings = getSettingsMock
      readonly setControlEnabled = setControlMock
      readonly setAmbientEnabled = setAmbientMock
      readonly revokeAllGlobal = revokeAllGlobalMock
      constructor(owner: Context) {
        super(owner, 'remote.avenloObservation')
      }
    }

    class AvenloPracticeNamespace extends Service {
      constructor(owner: Context) { super(owner, 'remote.avenloPractice') }
      readonly watchStatus = async function* () { yield { active: false, protectedGlobs: [], updatedAt: null } }
      readonly clear = async () => ({ ok: true, value: { active: false, protectedGlobs: [], updatedAt: null } })
    }

    class RemoteService extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount(contribution: TypertRemoteContribution) {
        const isPractice = contribution.package === practiceRemote.package
        const isObservation = contribution.package === observationRemote.package
        assert(isPractice || isObservation)
        const subFiber = ctx.plugin({
          name: isPractice ? 'remote.avenloPractice' : 'remote.avenloObservation',
          apply(subCtx) {
            if (isPractice) new AvenloPracticeNamespace(subCtx)
            else new AvenloObservationNamespace(subCtx)
          },
        })
        await subFiber
        return async () => { await subFiber.dispose() }
      }
    }

    new RemoteService()
    const locale = new LocaleRuntime(ctx)
    ctx.provide('locale', locale)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin(observationUi)
      await fiber
      await vi.waitFor(() => {
        expect(ctx.slots.entries('settings.section')).toHaveLength(1)
      })

      const sectionEntry = ctx.slots.entries('settings.section')[0]
      expect(sectionEntry).toBeDefined()
      expect(sectionEntry?.component).toBe(ObservationSettingsPage)
      expect(sectionEntry?.options).toMatchObject({
        id: OBSERVATION_SETTINGS_SECTION_ID,
        order: OBSERVATION_SETTINGS_SECTION_ORDER,
      })
      expect(OBSERVATION_SETTINGS_SECTION_ID).toBe('avenlo-observation')
      expect(OBSERVATION_SETTINGS_SECTION_ORDER).toBe(48)
      expect(resolveSlotLabel(sectionEntry?.options.label)).toBe('Computer Control')
      locale.setLocale('zh')
      expect(resolveSlotLabel(sectionEntry?.options.label)).toBe('电脑控制')

      const settingsInjected = Reflect.apply(sectionEntry!.inject!, undefined, [])
      assertSettingsInjected(settingsInjected)
      expect((await settingsInjected.setControlEnabled(true)).enableControl).toBe(true)
      expect(setControlMock).toHaveBeenCalledWith(true, undefined)

      // ObservationCapsule stays completely hidden (null) when active !== true even if ambientEnabled is true
      const capsuleEntry = ctx.slots.entries('conversation.session.header.utilities')
        .find(item => item.component === ObservationCapsule)
      expect(capsuleEntry).toBeDefined()
      const capsuleInjected = Reflect.apply(capsuleEntry!.inject!, undefined, [])
      assertCapsuleInjected(capsuleInjected)

      const ambientOnly: ObservationUiStatus = {
        active: false,
        observeTargets: [],
        controlTargets: [],
        lastTarget: null,
        updatedAt: null,
        ambientEnabled: true,
        ambientCategory: 'other',
        ambientPaused: false,
      }
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <ObservationCapsule
            sessionId={SessionId('sess-ambient-hidden')}
            t={formatZh as CapsuleProps['t']}
            status={async () => ambientOnly}
            watch={() => createPushStream(ambientOnly)}
            revoke={async () => idleStatus}
          />,
        )
      })
      expect(container.querySelector('[data-avenlo-ambient-capsule]')).toBeNull()
      expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
      expect(container.textContent).toBe('')

      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('renders Computer Control rows including ambient awareness switch, receives watchSettings updates, and revokes all permissions', async () => {
    let currentState: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: true,
      ambientCategory: 'coding',
      ambientPaused: false,
      activeObserveSessions: 3,
      activeControlSessions: 2,
    }
    let resetListener: (() => void) | undefined
    const watchQueue: ObservationSettingsView[] = []
    let wakeWatch: (() => void) | null = null
    let closedWatch = false
    const watchSettings = vi.fn((): RemoteStreamHandle<ObservationSettingsView, never> => ({
      send(): void {},
      end(): void { closedWatch = true; wakeWatch?.() },
      dispose(): void { closedWatch = true; wakeWatch?.() },
      async *[Symbol.asyncIterator]() {
        while (!closedWatch) {
          if (watchQueue.length === 0) {
            await new Promise<void>((resolve) => { wakeWatch = resolve })
            wakeWatch = null
            continue
          }
          const next = watchQueue.shift()
          if (next !== undefined) yield next
        }
      },
    }))

    const getSettings = vi.fn(async () => ({ ...currentState }))
    const setControlEnabled = vi.fn(async (enabled: boolean) => {
      currentState = {
        ...currentState,
        enableControl: enabled,
        activeControlSessions: enabled ? currentState.activeControlSessions : 0,
      }
      return { ...currentState }
    })
    const setAmbientEnabled = vi.fn(async (enabled: boolean): Promise<ObservationUiStatus> => {
      currentState = {
        ...currentState,
        ambientEnabled: enabled,
        ambientCategory: enabled ? 'coding' : 'blind',
        ambientPaused: !enabled,
      }
      return {
        active: false,
        observeTargets: [],
        controlTargets: [],
        lastTarget: null,
        updatedAt: null,
        ambientEnabled: currentState.ambientEnabled,
        ambientCategory: currentState.ambientCategory,
        ambientPaused: currentState.ambientPaused,
      }
    })
    const revokeAllGlobal = vi.fn(async () => {
      currentState = {
        ...currentState,
        activeObserveSessions: 0,
        activeControlSessions: 0,
      }
      return { ...currentState }
    })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={getSettings}
          watchSettings={watchSettings}
          setControlEnabled={setControlEnabled}
          setAmbientEnabled={setAmbientEnabled}
          revokeAllGlobal={revokeAllGlobal}
          subscribeReset={(listener) => {
            resetListener = listener
            return () => { resetListener = undefined }
          }}
        />,
      )
    })

    // Verify Computer Control page renders control, lightweight ambient awareness, and overview rows.
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.values(zh).every(v => v.trim().length > 0)).toBe(true)
    expect(Object.values(en).every(v => v.trim().length > 0)).toBe(true)
    expect(container.querySelector('h2')?.textContent).toBe('电脑控制')
    expect(container.querySelector('header p')).toBeNull()
    const controlCard = container.querySelector('[data-avenlo-settings-card="control"]')
    const ambientCard = container.querySelector('[data-avenlo-settings-card="ambient"]')
    const overviewCard = container.querySelector('[data-avenlo-settings-card="overview"]')
    expect(controlCard).not.toBeNull()
    expect(ambientCard).not.toBeNull()
    expect(overviewCard).not.toBeNull()
    expect(controlCard?.textContent).toContain('允许协助操作电脑')
    expect(controlCard?.textContent).toContain(zh.settingsControlDesc)
    const safetyDetails = controlCard?.querySelector('details')
    expect(safetyDetails).not.toBeNull()
    expect(safetyDetails?.open).toBe(false)
    expect(safetyDetails?.textContent).toContain(zh.settingsControlGuard1)
    expect(safetyDetails?.textContent).toContain(zh.settingsControlGuard2)
    expect(safetyDetails?.textContent).toContain(zh.settingsControlGuard3)
    expect(controlCard?.textContent).toContain('已开启')
    expect(controlCard?.textContent).not.toContain('Tier-2')
    expect(ambientCard?.textContent).toContain('轻量桌面感知（不耗额度）')
    expect(ambientCard?.textContent).toContain('感知中')
    expect(ambientCard?.querySelector('[data-avenlo-ambient-status]')?.textContent).toContain('编写代码')
    expect(overviewCard?.textContent).toContain('当前已授权权限')
    expect(container.querySelector('[data-avenlo-active-observe-count="3"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-active-control-count="2"]')).not.toBeNull()

    // 1. Turning OFF control switch immediately updates badge and zeroes active control session count (2 -> 0).
    const switches = container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')
    expect(switches).toHaveLength(2)
    const controlSwitch = switches[0]!
    const ambientSwitch = switches[1]!
    expect(controlSwitch.getAttribute('aria-checked')).toBe('true')
    expect(ambientSwitch.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      controlSwitch.click()
    })
    expect(setControlEnabled).toHaveBeenCalledWith(false, expect.any(AbortSignal))
    expect(controlSwitch.getAttribute('aria-checked')).toBe('false')
    expect(controlCard?.textContent).toContain('已关闭')
    expect(container.querySelector('[data-avenlo-active-control-count="0"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-active-observe-count="3"]')).not.toBeNull()

    // 1b. Toggling ambient switch off and back on calls setAmbientEnabled and updates badge + scene status.
    await act(async () => {
      ambientSwitch.click()
    })
    expect(setAmbientEnabled).toHaveBeenCalledWith(false, expect.any(AbortSignal))
    expect(ambientSwitch.getAttribute('aria-checked')).toBe('false')
    expect(ambientCard?.textContent).toContain(zh.settingsAmbientBadgeOff)
    expect(ambientCard?.querySelector('[data-avenlo-ambient-status]')).toBeNull()

    await act(async () => {
      ambientSwitch.click()
    })
    expect(setAmbientEnabled).toHaveBeenCalledWith(true, expect.any(AbortSignal))
    expect(ambientSwitch.getAttribute('aria-checked')).toBe('true')
    expect(ambientCard?.textContent).toContain(zh.settingsAmbientBadgeOn)

    // 2. External change pushed via `watchSettings` updates control and ambient privacy-pause state in real time!
    await act(async () => {
      watchQueue.push({
        ...currentState,
        enableControl: true,
        ambientEnabled: true,
        ambientCategory: 'blind',
        ambientPaused: true,
        activeControlSessions: 1,
      })
      wakeWatch?.()
      await Promise.resolve()
    })
    expect(controlSwitch.getAttribute('aria-checked')).toBe('true')
    expect(controlCard?.textContent).toContain('已开启')
    expect(ambientCard?.textContent).toContain(zh.settingsAmbientBadgePaused)
    expect(ambientCard?.querySelector('[data-avenlo-ambient-status]')?.textContent).toContain(zh.settingsAmbientPausedHint)
    expect(container.querySelector('[data-avenlo-active-control-count="1"]')).not.toBeNull()

    // 3. Connection reset reloads latest state.
    currentState = {
      ...currentState,
      enableControl: false,
      activeObserveSessions: 2,
      activeControlSessions: 0,
    }
    await act(async () => {
      resetListener?.()
    })
    expect(controlSwitch.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-avenlo-active-observe-count="2"]')).not.toBeNull()

    // 4. One-click revoke clears remaining observe sessions (2 -> 0), displays confirmation, and disables button afterward.
    const revokeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-revoke-all-btn]')
    assert(revokeBtn)
    expect(revokeBtn.textContent).toBe('全部收回')
    expect(revokeBtn.disabled).toBe(false)
    await act(async () => {
      revokeBtn.click()
    })
    expect(revokeAllGlobal).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect(container.querySelector('[data-avenlo-active-observe-count="0"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-active-control-count="0"]')).not.toBeNull()
    expect(overviewCard?.textContent).toContain(zh.settingsOverviewNone)
    expect(revokeBtn.disabled).toBe(true)
    expect(overviewCard?.querySelector('[role="status"]')?.textContent).toContain('已收回所有对话的屏幕查看与电脑操作权限')
  })

  it('surfaces accessible error alerts on failed mutations without corrupting confirmed toggle state', async () => {
    const initial: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 1,
      activeControlSessions: 0,
    }
    const setControlEnabled = vi.fn().mockRejectedValue(new Error('disk write failed'))
    const revokeAllGlobal = vi.fn().mockRejectedValue(new Error('rpc disconnected'))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={async () => initial}
          setControlEnabled={setControlEnabled}
          setAmbientEnabled={async () => ({
            active: false,
            observeTargets: [],
            controlTargets: [],
            lastTarget: null,
            updatedAt: null,
          })}
          revokeAllGlobal={revokeAllGlobal}
        />,
      )
    })

    const controlSwitch = container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[0]!
    await act(async () => {
      controlSwitch.click()
    })
    expect(controlSwitch.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('设置保存失败')

    const revokeBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-revoke-all-btn]')!
    await act(async () => {
      revokeBtn.click()
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('权限收回失败')
    expect(container.querySelector('[data-avenlo-active-observe-count="1"]')).not.toBeNull()
  })

  it('guards against slow getSettings overwriting watchSettings and clears stale error/revoke banners on retry', async () => {
    const initialDeferred = Promise.withResolvers<ObservationSettingsView>()
    const authoritativeAfterFail: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }
    const pushedFrame: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: true,
      ambientCategory: 'coding',
      ambientPaused: false,
      activeObserveSessions: 2,
      activeControlSessions: 1,
    }

    const getSettings = vi.fn()
      .mockImplementationOnce(() => initialDeferred.promise)
      .mockRejectedValueOnce(new Error('retry test temporary error'))
      .mockResolvedValueOnce(authoritativeAfterFail)
    const watchSettings = vi.fn((): RemoteStreamHandle<ObservationSettingsView, never> => createPushStream(pushedFrame as never) as never)
    const setControlEnabled = vi.fn().mockRejectedValue(new Error('persist failed'))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={getSettings}
          watchSettings={watchSettings}
          setControlEnabled={setControlEnabled}
          revokeAllGlobal={async () => authoritativeAfterFail}
        />,
      )
    })

    // watchSettings has already delivered enableControl: true!
    const switchEl = container.querySelector<HTMLButtonElement>('button[role="switch"]')!
    expect(switchEl.getAttribute('aria-checked')).toBe('true')

    // Now the stale initial getSettings resolves with enableControl: false -> MUST NOT overwrite!
    await act(async () => {
      initialDeferred.resolve(authoritativeAfterFail)
    })
    expect(switchEl.getAttribute('aria-checked')).toBe('true')

    // Failing setControlEnabled(false -> throws) refreshes authoritative state & shows alert.
    await act(async () => { switchEl.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('设置保存失败')
    })

    // Now simulate retry load: clears prior errorMessage banner cleanly once authoritative state loads.
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          key="retry-check"
          t={formatZh as SettingsProps['t']}
          getSettings={vi.fn()
            .mockRejectedValueOnce(new Error('boot failed'))
            .mockResolvedValueOnce(authoritativeAfterFail)}
          setControlEnabled={setControlEnabled}
          revokeAllGlobal={async () => authoritativeAfterFail}
        />,
      )
    })
    const retryBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === '重新加载')
    assert(retryBtn)
    await act(async () => { retryBtn.click() })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')).toBeNull()
    })
  })

  it('does not render fake default toggle or zero-session overview cards while loading or after initial load failure', async () => {
    const initialDeferred = Promise.withResolvers<ObservationSettingsView>()
    const realSettings: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 1,
      activeControlSessions: 1,
    }
    const getSettings = vi.fn()
      .mockImplementationOnce(() => initialDeferred.promise)
      .mockResolvedValueOnce(realSettings)

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={getSettings}
          setControlEnabled={async () => realSettings}
          revokeAllGlobal={async () => realSettings}
        />,
      )
    })

    // While initial getSettings is still pending, do NOT render fake control/overview cards ("已关闭", 0 active sessions).
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.settingsLoading)
    expect(container.querySelector('[data-avenlo-settings-card="control"]')).toBeNull()
    expect(container.querySelector('[data-avenlo-settings-card="overview"]')).toBeNull()
    expect(container.querySelector('button[role="switch"]')).toBeNull()
    expect(container.textContent).not.toContain(zh.settingsControlBadgeOff)
    expect(container.textContent).not.toContain(zh.settingsOverviewNone)

    // When initial load fails, keep fake default cards hidden underneath the error banner.
    await act(async () => {
      initialDeferred.reject(new Error('network error'))
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh.settingsLoadFailed)
    })
    expect(container.querySelector('[data-avenlo-settings-card="control"]')).toBeNull()
    expect(container.querySelector('[data-avenlo-settings-card="overview"]')).toBeNull()
    expect(container.querySelector('button[role="switch"]')).toBeNull()
    expect(container.textContent).not.toContain(zh.settingsControlBadgeOff)
    expect(container.textContent).not.toContain(zh.settingsOverviewNone)

    // Retry loads authoritative settings cleanly.
    const retryBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.settingsRetryButton)
    assert(retryBtn)
    await act(async () => {
      retryBtn.click()
    })
    await vi.waitFor(() => {
      expect(container.querySelector('[data-avenlo-settings-card="control"]')).not.toBeNull()
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('button[role="switch"]')?.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-avenlo-active-observe-count="1"]')).not.toBeNull()
  })

  it('re-establishes watchSettings stream when subscribeReset triggers', async () => {
    const base: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }
    let resetListener: (() => void) | undefined
    const disposed = vi.fn()
    const watchSettings = vi.fn((): RemoteStreamHandle<ObservationSettingsView, never> => {
      let ended = false
      return {
        send(): void {},
        end(): void { ended = true },
        dispose(): void { ended = true; disposed() },
        async *[Symbol.asyncIterator]() {
          yield { ...base }
          while (!ended) {
            await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
          }
        },
      }
    })

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={vi.fn(async () => ({ ...base }))}
          watchSettings={watchSettings}
          setControlEnabled={vi.fn(async () => ({ ...base }))}
          revokeAllGlobal={vi.fn(async () => ({ ...base }))}
          subscribeReset={(listener) => {
            resetListener = listener
            return () => { resetListener = undefined }
          }}
        />,
      )
    })
    expect(watchSettings).toHaveBeenCalledTimes(1)

    await act(async () => {
      resetListener?.()
    })
    expect(disposed).toHaveBeenCalled()
    expect(watchSettings).toHaveBeenCalledTimes(2)
  })
})
