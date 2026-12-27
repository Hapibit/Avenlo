// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import type { ObservationSettingsView, ObservationUiStatus, R2ConfirmationPreview } from '@deepseek-ai/dsh-avenlo-observation/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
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

function mountObservationRemoteService(
  ctx: Context,
  install: (subCtx: Context) => void,
): void {
  class ObservationTestRemoteService extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(contribution: TypertRemoteContribution) {
      assert(contribution.package === observationRemote.package)
      const subFiber = ctx.plugin({
        name: 'remote:avenloObservation',
        apply(subCtx) {
          install(subCtx)
        },
      })
      await subFiber
      return async () => { await subFiber.dispose() }
    }
  }
  new ObservationTestRemoteService()
}

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, unknown>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function createPushStream<T>(initial: T): RemoteStreamHandle<T, never> {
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

function assertCapsuleInjected(value: unknown): asserts value is ObservationCapsuleInjected & {
  readonly watchR2Prompt?: CapsuleProps['watchR2Prompt']
  readonly getR2Preview?: CapsuleProps['getR2Preview']
  readonly onR2Decision?: CapsuleProps['onR2Decision']
  readonly subscribeR2Token?: CapsuleProps['subscribeR2Token']
} {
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
    const setFeatureSettingsMock = vi.fn(async (patch: Record<string, unknown>): Promise<RemoteResult<ObservationSettingsView>> => ({
      ok: true,
      value: { ...baseSettings, ...patch },
    }))
    const watchR2PromptMock = vi.fn((): RemoteStreamHandle<R2ConfirmationPreview | null, never> => ({
      send(): void {},
      end(): void {},
      dispose(): void {},
      async *[Symbol.asyncIterator]() {
        yield null
      },
    }))
    const getR2PreviewMock = vi.fn(async (): Promise<RemoteResult<R2ConfirmationPreview | null>> => ({
      ok: true,
      value: null,
    }))

    class AvenloObservationNamespace extends Service {
      readonly status = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idleStatus }))
      readonly watch = vi.fn(() => createPushStream(idleStatus))
      readonly revoke = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idleStatus }))
      readonly getSettings = getSettingsMock
      readonly setControlEnabled = setControlMock
      readonly setAmbientEnabled = setAmbientMock
      readonly setFeatureSettings = setFeatureSettingsMock
      readonly watchR2Prompt = watchR2PromptMock
      readonly getR2Preview = getR2PreviewMock
      readonly revokeAllGlobal = revokeAllGlobalMock
      constructor(owner: Context) {
        super(owner, 'remote:avenloObservation')
      }
    }

    mountObservationRemoteService(ctx, (subCtx) => {
      new AvenloObservationNamespace(subCtx)
    })
    const locale = new LocaleRuntime(ctx)
    ctx.provide('locale', locale)
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    }, ({ renderSlot }) => (
      <>
        {renderSlot('conversation.session.header.utilities', {})}
        {renderSlot('settings.section', { close: () => {} })}
      </>
    ))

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
      const extendedInjected = settingsInjected as ObservationSettingsInjected & {
        setFeatureSettings?: (patch: Record<string, unknown>, signal?: AbortSignal) => Promise<ObservationSettingsView>
        watchR2Prompt?: (sessionId: string, signal?: AbortSignal) => AsyncIterable<R2ConfirmationPreview | null>
        getR2Preview?: (sessionId: string, token: string, signal?: AbortSignal) => Promise<R2ConfirmationPreview | null>
      }
      expect(typeof extendedInjected.setFeatureSettings).toBe('function')
      expect(typeof extendedInjected.watchR2Prompt).toBe('function')
      expect(typeof extendedInjected.getR2Preview).toBe('function')
      expect((await extendedInjected.setFeatureSettings!({ coDriveEnabled: false })).coDriveEnabled).toBe(false)
      expect(setFeatureSettingsMock).toHaveBeenCalledWith({ coDriveEnabled: false }, undefined)
      const watchIter = extendedInjected.watchR2Prompt!('sess-1')[Symbol.asyncIterator]()
      const watchedFrame = await watchIter.next()
      expect(watchedFrame.value).toBeNull()
      expect(watchR2PromptMock).toHaveBeenCalledWith('sess-1', undefined)
      expect(await extendedInjected.getR2Preview!('sess-1', 'tok-1')).toBeNull()
      expect(getR2PreviewMock).toHaveBeenCalledWith('sess-1', 'tok-1', undefined)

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
    expect(container.querySelector('[data-avenlo-settings-card="fast-control"]')).toBeNull()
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
    expect(overviewCard?.textContent).toContain(zh.settingsOverviewTitle)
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
    expect(controlCard?.textContent).not.toContain('已开启')
    expect(controlCard?.textContent).not.toContain('已关闭')
    expect(container.querySelector('[data-avenlo-active-control-count="0"]')).not.toBeNull()
    expect(container.querySelector('[data-avenlo-active-observe-count="3"]')).not.toBeNull()

    // 1b. Toggling ambient switch off and back on calls setAmbientEnabled and updates badge + scene status.
    await act(async () => {
      ambientSwitch.click()
    })
    expect(setAmbientEnabled).toHaveBeenCalledWith(false, expect.any(AbortSignal))
    expect(ambientSwitch.getAttribute('aria-checked')).toBe('false')
    expect(ambientCard?.textContent).not.toContain(zh.settingsAmbientBadgeOn)
    expect(ambientCard?.textContent).not.toContain(zh.settingsAmbientBadgePaused)
    expect(ambientCard?.textContent).not.toContain('已关闭')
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
    const watchSettings = vi.fn((): RemoteStreamHandle<ObservationSettingsView, never> => createPushStream(pushedFrame))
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

    // While initial getSettings is still pending, do NOT render fake control/overview cards (0 active sessions).
    expect(container.querySelector('[role="status"]')?.textContent).toBe(zh.settingsLoading)
    expect(container.querySelector('[data-avenlo-settings-card="control"]')).toBeNull()
    expect(container.querySelector('[data-avenlo-settings-card="overview"]')).toBeNull()
    expect(container.querySelector('button[role="switch"]')).toBeNull()
    expect(container.textContent).not.toContain(zh.settingsControlBadgeOn)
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
    expect(container.textContent).not.toContain(zh.settingsControlBadgeOn)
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

  it('renders Vision Grounder and Co-Driving/Spotlight controls', async () => {
    const base: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 1,
      activeControlSessions: 1,
    }
    let featureState = {
      ...base,
      groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
      groundingModel: 'UI-TARS-1.5-7B',
      coDriveEnabled: true,
      spotlightEnabled: true,
    }
    const setFeatureSettings = vi.fn(async (patch: Partial<ObservationSettingsView>) => {
      featureState = { ...featureState, ...patch }
      return { ...featureState }
    })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={async () => ({ ...featureState })}
          setControlEnabled={async () => ({ ...featureState })}
          revokeAllGlobal={async () => ({ ...featureState })}
          setFeatureSettings={setFeatureSettings}
        />,
      )
    })

    const coDriveCard = container.querySelector('[data-avenlo-settings-card="codrive"]')
    const coDriveSwitches = coDriveCard?.querySelectorAll<HTMLButtonElement>('button[role="switch"]')
    const coDriveSwitch = coDriveSwitches?.[0]
    const spotlightSwitch = coDriveSwitches?.[1]
    const endpointInput = container.querySelector<HTMLInputElement>('[data-avenlo-grounding-endpoint]')
    const modelInput = container.querySelector<HTMLInputElement>('[data-avenlo-grounding-model]')
    const saveBtn = container.querySelector<HTMLButtonElement>('[data-avenlo-grounding-save]')
    assert(coDriveSwitch && spotlightSwitch && endpointInput && modelInput && saveBtn)

    expect(coDriveSwitch.getAttribute('aria-checked')).toBe('true')
    expect(spotlightSwitch.getAttribute('aria-checked')).toBe('true')
    expect(endpointInput.value).toBe('http://127.0.0.1:8000/v1/chat/completions')
    expect(modelInput.value).toBe('UI-TARS-1.5-7B')

    await act(async () => { coDriveSwitch.click() })
    expect(setFeatureSettings).toHaveBeenCalledWith({ coDriveEnabled: false }, expect.any(AbortSignal))
    expect(coDriveSwitch.getAttribute('aria-checked')).toBe('false')

    await act(async () => { spotlightSwitch.click() })
    expect(setFeatureSettings).toHaveBeenCalledWith({ spotlightEnabled: false }, expect.any(AbortSignal))
    expect(spotlightSwitch.getAttribute('aria-checked')).toBe('false')

    const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    const setInputValue: unknown = valueDesc !== undefined ? Reflect.get(valueDesc, 'set') : undefined
    assert(typeof setInputValue === 'function')
    await act(async () => {
      Reflect.apply(setInputValue as (this: HTMLInputElement, val: string) => void, endpointInput, ['  http://127.0.0.1:9001/v1/chat/completions  '])
      endpointInput.dispatchEvent(new Event('input', { bubbles: true }))
      Reflect.apply(setInputValue as (this: HTMLInputElement, val: string) => void, modelInput, ['  UI-TARS-2-7B '])
      modelInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // <input type="url" /> natively strips leading/trailing ASCII whitespace on value assignment.
    expect(endpointInput.value).toBe('http://127.0.0.1:9001/v1/chat/completions')
    expect(modelInput.value).toBe('  UI-TARS-2-7B ')

    await act(async () => { saveBtn.click() })
    expect(setFeatureSettings).toHaveBeenCalledWith(
      {
        groundingEndpoint: 'http://127.0.0.1:9001/v1/chat/completions',
        groundingModel: 'UI-TARS-2-7B',
      },
      expect.any(AbortSignal),
    )
    expect(document.body.querySelector('[data-avenlo-r2-modal]')).toBeNull()
  })

  it('renders ObservationCapsule live session R2 highlighted PNG modal and settles all 3 buttons via pendingInteraction.answer', async () => {
    const ctx = new Context()
    const sessionId = SessionId('sess-capsule-r2')
    const answerSpy = vi.fn(async (_answer: unknown) => {})
    const activeStatus: ObservationUiStatus = {
      active: true,
      observeTargets: ['WeChat'],
      controlTargets: ['WeChat'],
      lastTarget: 'WeChat',
      updatedAt: '2026-12-12T00:00:00Z',
    }
    const baseSettings: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 1,
      activeControlSessions: 1,
    }
    const capsulePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const r2Frame: R2ConfirmationPreview = {
      token: 'cap-tok-1',
      sessionId,
      actionSummary: '点击「发送」',
      targetLabel: 'WeChat',
      pngBase64: capsulePngBase64,
      expiresAt: Date.now() + 60_000,
    }

    const r2PromptStream: RemoteStreamHandle<R2ConfirmationPreview | null, never> = {
      send(): void {},
      end(): void {},
      dispose(): void {},
      async *[Symbol.asyncIterator]() {
        yield r2Frame
      },
    }

    class AvenloObservationNamespace extends Service {
      readonly status = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: activeStatus }))
      readonly watch = vi.fn(() => createPushStream(activeStatus))
      readonly revoke = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: activeStatus }))
      readonly getSettings = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseSettings }))
      readonly setControlEnabled = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseSettings }))
      readonly setAmbientEnabled = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: activeStatus }))
      readonly setFeatureSettings = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseSettings }))
      readonly watchR2Prompt = vi.fn(() => r2PromptStream)
      readonly getR2Preview = vi.fn(async (): Promise<RemoteResult<R2ConfirmationPreview | null>> => ({ ok: true, value: r2Frame }))
      readonly revokeAllGlobal = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseSettings }))
      constructor(owner: Context) {
        super(owner, 'remote:avenloObservation')
      }
    }

    mountObservationRemoteService(ctx, (subCtx) => {
      new AvenloObservationNamespace(subCtx)
    })
    const statusMap = new Map<SessionId, { readonly pendingInteraction: Record<string, unknown> }>([
      [
        sessionId,
        {
          pendingInteraction: {
            sessionId,
            questions: [
              {
                id: 'avenlo-control-r2-consent',
                detail: '[r2-preview:cap-tok-1]',
                options: [
                  { label: '允许本次操作 (Allow Once)' },
                  { label: '允许本会话 (Allow Session)' },
                  { label: '拒绝 (Deny)' },
                ],
              },
            ],
            answer: answerSpy,
          },
        },
      ],
    ])
    class UiSessionService extends Service {
      readonly sessionStatus = {
        getSnapshot: () => statusMap,
        subscribe: () => () => {},
      }
      constructor() { super(ctx, 'uiSession') }
    }
    new UiSessionService()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    }, ({ renderSlot }) => (
      <>
        {renderSlot('conversation.session.header.utilities', {})}
        {renderSlot('settings.section', { close: () => {} })}
      </>
    ))

    const fiber = ctx.plugin(observationUi)
    try {
      await fiber
      await vi.waitFor(() => {
        const entries = ctx.slots.entries('conversation.session.header.utilities')
        expect(entries.some(e => e.component === ObservationCapsule)).toBe(true)
      })
      const capsuleEntry = ctx.slots.entries('conversation.session.header.utilities')
        .find(e => e.component === ObservationCapsule)!
      const injected: unknown = Reflect.apply(capsuleEntry.inject!, undefined, [])
      assertCapsuleInjected(injected)
      expect(typeof injected.watchR2Prompt).toBe('function')
      expect(typeof injected.getR2Preview).toBe('function')
      expect(typeof injected.onR2Decision).toBe('function')

      root = createRoot(container)
      for (const [btnAttr, expectedLabel] of [
        ['[data-avenlo-r2-allow-once]', '允许本次操作 (Allow Once)'],
        ['[data-avenlo-r2-allow-session]', '允许本会话 (Allow Session)'],
        ['[data-avenlo-r2-deny]', '拒绝 (Deny)'],
      ] as const) {
        await act(async () => {
          root!.render(
            <ObservationCapsule
              sessionId={sessionId}
              t={formatZh as CapsuleProps['t']}
              status={injected.status}
              watch={injected.watch}
              revoke={injected.revoke}
              {...(injected.watchR2Prompt === undefined ? {} : { watchR2Prompt: injected.watchR2Prompt })}
              {...(injected.getR2Preview === undefined ? {} : { getR2Preview: injected.getR2Preview })}
              {...(injected.onR2Decision === undefined ? {} : { onR2Decision: injected.onR2Decision })}
              {...(injected.subscribeR2Token === undefined ? {} : { subscribeR2Token: injected.subscribeR2Token })}
            />,
          )
        })
        await vi.waitFor(() => {
          const modal = document.body.querySelector('[data-avenlo-r2-modal]')
          expect(modal).not.toBeNull()
          const img = modal!.querySelector('[data-avenlo-r2-preview-img]')
          expect(img?.getAttribute('src')).toBe(`data:image/png;base64,${capsulePngBase64}`)
        })
        const btn = document.body.querySelector<HTMLButtonElement>(btnAttr)
        expect(btn).not.toBeNull()
        await act(async () => {
          btn!.click()
        })
        expect(answerSpy).toHaveBeenLastCalledWith({
          answers: [{ id: 'avenlo-control-r2-consent', selected: [expectedLabel] }],
        })
        await act(async () => {
          root!.render(<div />)
        })
      }
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('P0-1: routes avenlo-control-r2-consent for avenlo-skydive-* sessions through SkydiveApprovalHost while still rejecting observe/control consent prompts', async () => {
    const ctx = new Context()
    let activeSessionId: SessionId = SessionId('avenlo-skydive-r2-test')
    const capsulePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII='
    const makeR2Frame = (): R2ConfirmationPreview => ({
      token: 'skydive-r2-tok-1',
      sessionId: activeSessionId,
      targetLabel: 'Chrome',
      actionSummary: 'click「确认支付」',
      pngBase64: capsulePngBase64,
      expiresAt: Date.now() + 30_000,
    })
    const r2PromptStream: RemoteStreamHandle<R2ConfirmationPreview | null, never> = {
      send(): void {},
      end(): void {},
      dispose: () => {},
      async *[Symbol.asyncIterator]() {
        yield makeR2Frame()
      },
    }
    const emptyStatusValue: ObservationUiStatus = {
      active: false, observeTargets: [], controlTargets: [], lastTarget: null, updatedAt: '2026-12-12T00:00:00Z',
    }
    const emptyStatusStream: RemoteStreamHandle<ObservationUiStatus, never> = {
      send(): void {},
      end(): void {},
      dispose: () => {},
      async *[Symbol.asyncIterator]() {
        yield emptyStatusValue
      },
    }
    type QuestionHandler = (
      this: unknown,
      req: { questions: Array<{ id: string; detail?: string; options?: Array<{ label: string }> }>; signal?: AbortSignal },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
    let userQuestionHandler: QuestionHandler | undefined

    const baseCfg: ObservationSettingsView = {
      enableControl: true, ambientEnabled: false, ambientCategory: 'blind',
      ambientPaused: true, activeObserveSessions: 0, activeControlSessions: 0,
    }
    class AvenloObservationNamespace extends Service {
      constructor(owner: Context) { super(owner, 'remote:avenloObservation') }
      readonly status = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: emptyStatusValue }))
      readonly watch = vi.fn(() => emptyStatusStream)
      readonly revoke = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: emptyStatusValue }))
      readonly setAmbientEnabled = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: emptyStatusValue }))
      readonly getSettings = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseCfg }))
      readonly setControlEnabled = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseCfg }))
      readonly revokeAllGlobal = vi.fn(async (): Promise<RemoteResult<ObservationSettingsView>> => ({ ok: true, value: baseCfg }))
      readonly watchR2Prompt = vi.fn(() => r2PromptStream)
      readonly getR2Preview = vi.fn(async (): Promise<RemoteResult<R2ConfirmationPreview | null>> => ({ ok: true, value: makeR2Frame() }))
    }
    class RemoteService extends Service {
      constructor() { super(ctx, 'remote') }
      readonly $on = (name: string, fn: QuestionHandler) => {
        if (name === 'user-questions/request') userQuestionHandler = fn
        return () => { if (userQuestionHandler === fn) userQuestionHandler = undefined }
      }
      async $mount(contribution: TypertRemoteContribution) {
        assert(contribution.package === observationRemote.package)
        const mounted = ctx.plugin({
          name: 'remote:avenloObservation',
          apply(subCtx) {
            new AvenloObservationNamespace(subCtx)
          },
        })
        await mounted
        return async () => { await mounted.dispose() }
      }
    }
    new RemoteService()
    ctx.provide('sessions', {
      scopeOf: () => activeSessionId,
      list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
      binding: () => undefined,
      create: async ({ sessionId: id }: { sessionId: SessionId }) => id,
      retain: (id: SessionId) => ({ sessionId: id, ready: Promise.resolve({ sessionId: id }), release: () => {} }),
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
      },
    }, ({ renderSlot }) => (
      <>
        {renderSlot('conversation.session.header.utilities', {})}
        {renderSlot('settings.section', { close: () => {} })}
        {renderSlot('shell.overlay', {})}
        {renderSlot('sidebar.footer.action', { wide: true })}
      </>
    ))

    const fiber = ctx.plugin(observationUi)
    try {
      await fiber
      await vi.waitFor(() => {
        expect(userQuestionHandler).toBeDefined()
        expect(ctx.slots.entries('sidebar.footer.action').some(e => e.component === observationUi.SkydiveLauncher)).toBe(true)
      })

      // Retain the live Skydive control session so channel.activeId() matches activeSessionId.
      const launcherEntry = ctx.slots.entries('sidebar.footer.action')
        .find(e => e.component === observationUi.SkydiveLauncher)!
      const launcherInjected = Reflect.apply(launcherEntry.inject!, undefined, []) as {
        watchTarget(listener: (target: { id: SessionId; running: boolean }) => void): () => void
        prepareControl(id: string, signal: AbortSignal): Promise<void>
      }
      const stopWatchTarget = launcherInjected.watchTarget((target) => { activeSessionId = target.id })
      stopWatchTarget()
      expect(activeSessionId.startsWith('avenlo-skydive-')).toBe(true)
      await launcherInjected.prepareControl(activeSessionId, new AbortController().signal)

      // Non-R2 desktop consent prompts MUST still be rejected in avenlo-skydive-* sessions.
      await expect(userQuestionHandler!.call({}, {
        questions: [{ id: 'avenlo-control-consent', options: [{ label: 'Allow' }] }],
      }, async () => ({ answers: [] }))).rejects.toThrow('Skydive control session does not prompt for desktop authorization')

      // R2 confirmation prompt MUST NOT throw: it must suspend until onR2Decision settles it!
      const r2Promise = userQuestionHandler!.call({}, {
        questions: [{
          id: 'avenlo-control-r2-consent',
          detail: '[r2-preview:skydive-r2-tok-1]',
          options: [
            { label: '允许本次操作 (Allow this action)' },
            { label: '拒绝 (Deny)' },
          ],
        }],
      }, async () => ({ answers: [] }))

      const capsuleEntry = ctx.slots.entries('conversation.session.header.utilities')
        .find(e => e.component === ObservationCapsule)!
      const injected: unknown = Reflect.apply(capsuleEntry.inject!, undefined, [])
      assertCapsuleInjected(injected)

      let seenToken: string | undefined
      const off = injected.subscribeR2Token!(activeSessionId, (tok) => { seenToken = tok })
      expect(seenToken).toBe('skydive-r2-tok-1')
      off()

      await injected.onR2Decision!('allow-once', makeR2Frame())
      await expect(r2Promise).resolves.toEqual({
        answers: [{ id: 'avenlo-control-r2-consent', selected: ['允许本次操作 (Allow this action)'] }],
      })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('visually dims dependent coDrive/spotlight controls with prerequisite hint when enableControl is off while keeping them configurable', async () => {
    let state = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind' as const,
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
      coDriveEnabled: true,
      spotlightEnabled: true,
    }
    const setControlEnabled = vi.fn(async (enabled: boolean) => {
      state = { ...state, enableControl: enabled }
      return { ...state }
    })
    const setFeatureSettings = vi.fn(async (patch: Partial<typeof state>) => {
      state = { ...state, ...patch }
      return { ...state }
    })

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={async () => ({ ...state })}
          setControlEnabled={setControlEnabled}
          revokeAllGlobal={async () => ({ ...state })}
          setFeatureSettings={setFeatureSettings}
        />,
      )
    })

    const coDriveCard = container.querySelector('[data-avenlo-settings-card="codrive"]')
    expect(coDriveCard?.getAttribute('data-control-inactive')).toBe('true')
    expect(coDriveCard?.querySelector('[data-avenlo-codrive-inactive-hint]')?.textContent)
      .toBe(zh.settingsCoDriveRequiresControl)

    const preferences = coDriveCard?.querySelector('details')
    expect(preferences?.open).toBe(false)
    await act(async () => { preferences?.querySelector('summary')?.click() })
    expect(preferences?.open).toBe(true)
    // Pre-configuration remains allowed even when master control switch is off
    const coDriveSwitches = coDriveCard?.querySelectorAll<HTMLButtonElement>('button[role="switch"]')
    const coDriveSwitch = coDriveSwitches?.[0]
    assert(coDriveSwitch)
    expect(coDriveSwitch.disabled).toBe(false)
    await act(async () => { coDriveSwitch.click() })
    expect(setFeatureSettings).toHaveBeenCalledWith({ coDriveEnabled: false }, expect.any(AbortSignal))

    // Enabling master control clears inactive dim and prerequisite hint
    const controlSwitch = container.querySelector('[data-avenlo-settings-card="control"] button[role="switch"]')
    assert(controlSwitch instanceof HTMLButtonElement)
    await act(async () => { controlSwitch.click() })
    expect(coDriveCard?.getAttribute('data-control-inactive')).toBeNull()
    expect(coDriveCard?.querySelector('[data-avenlo-codrive-inactive-hint]')).toBeNull()
  })

  it('keeps grounding details open when clearing endpoint draft so user can retype or save empty', async () => {
    const setFeatureSettings = vi.fn(async (patch: { groundingEndpoint?: string; groundingModel?: string }) => ({
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'blind' as const,
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
      groundingEndpoint: patch.groundingEndpoint ?? '',
      groundingModel: patch.groundingModel ?? '',
    }))
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={async () => ({
            enableControl: true,
            ambientEnabled: false,
            ambientCategory: 'blind' as const,
            ambientPaused: true,
            activeObserveSessions: 0,
            activeControlSessions: 0,
            groundingEndpoint: 'http://127.0.0.1:8000/v1',
            groundingModel: '',
          })}
          setControlEnabled={vi.fn(async () => ({
            enableControl: true,
            ambientEnabled: false,
            ambientCategory: 'blind' as const,
            ambientPaused: true,
            activeObserveSessions: 0,
            activeControlSessions: 0,
          }))}
          revokeAllGlobal={vi.fn(async () => ({
            enableControl: true,
            ambientEnabled: false,
            ambientCategory: 'blind' as const,
            ambientPaused: true,
            activeObserveSessions: 0,
            activeControlSessions: 0,
          }))}
          setFeatureSettings={setFeatureSettings}
        />,
      )
    })

    const groundingCard = container.querySelector('[data-avenlo-settings-card="grounding"]')
    const details = groundingCard?.querySelector('details')
    const endpointInput = groundingCard?.querySelector<HTMLInputElement>('[data-avenlo-grounding-endpoint]')
    assert(details && endpointInput)
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain(zh.settingsGroundingConfigured)
    await act(async () => { details.querySelector('summary')?.click() })
    expect(details.open).toBe(true)

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(endpointInput, '')
      endpointInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(details.open).toBe(true)
    expect(groundingCard?.querySelector('[data-avenlo-grounding-save]')).not.toBeNull()
    expect(details.querySelector('summary')?.textContent).toContain(zh.settingsGroundingDraft)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-avenlo-codrive-switch]')?.click() })
    expect(endpointInput.value).toBe('')
    expect(details.querySelector('summary')?.textContent).toContain(zh.settingsGroundingDraft)
    expect(details.textContent).not.toContain(zh.settingsGroundingSavedNotice)
  })

  it('omits the redundant fast-control card and conveys built-in fast control, kill-switch, and redirect copy in zh and en', async () => {
    const settingsWithFastFields: ObservationSettingsView = {
      enableControl: true,
      ambientEnabled: false,
      ambientCategory: 'coding',
      ambientPaused: false,
      activeObserveSessions: 0,
      activeControlSessions: 0,
      mouseSpeed: 'instant',
      dryRunDefault: false,
      cornerFailSafe: true,
    }
    const formatDict = (
      dict: Readonly<Record<ObservationUiKey, string>>,
      key: ObservationUiKey,
      params?: Readonly<Record<string, unknown>>,
    ): string => {
      let text = dict[key]
      if (params !== undefined) {
        for (const [k, v] of Object.entries(params)) {
          text = text.replaceAll(`{${k}}`, String(v))
        }
      }
      return text
    }

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={((key: ObservationUiKey, params?: Readonly<Record<string, unknown>>) => formatDict(zh, key, params)) as SettingsProps['t']}
          getSettings={async () => settingsWithFastFields}
          setControlEnabled={async () => settingsWithFastFields}
          revokeAllGlobal={async () => settingsWithFastFields}
        />,
      )
    })

    expect(container.querySelector('[data-avenlo-settings-card="fast-control"]')).toBeNull()
    const zhControlCard = container.querySelector('[data-avenlo-settings-card="control"]')
    expect(zhControlCard?.textContent).toContain('快速桌面操作')
    expect(zhControlCard?.textContent).toContain('实时看屏')
    expect(zhControlCard?.textContent).toContain('双击 Esc')
    expect(zhControlCard?.textContent).toContain('屏幕四角')
    expect(zhControlCard?.textContent).toContain('说话或打字')

    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={((key: ObservationUiKey, params?: Readonly<Record<string, unknown>>) => formatDict(en, key, params)) as SettingsProps['t']}
          getSettings={async () => settingsWithFastFields}
          setControlEnabled={async () => settingsWithFastFields}
          revokeAllGlobal={async () => settingsWithFastFields}
        />,
      )
    })

    expect(container.querySelector('[data-avenlo-settings-card="fast-control"]')).toBeNull()
    const enControlCard = container.querySelector('[data-avenlo-settings-card="control"]')
    expect(enControlCard?.textContent).toContain('fast desktop control')
    expect(enControlCard?.textContent).toContain('live screen co-pilot')
    expect(enControlCard?.textContent).toContain('double-tap Esc')
    expect(enControlCard?.textContent).toContain('screen corner')
    expect(enControlCard?.textContent).toContain('speak or type')

    const removedKeyPattern = /^settings(?:FastControl|MouseSpeed|DryRun|CornerFailSafe)/
    expect(Object.keys(zh).some(key => removedKeyPattern.test(key))).toBe(false)
    expect(Object.keys(en).some(key => removedKeyPattern.test(key))).toBe(false)
    const jargonPattern = /\b(?:Win32|WM_INPUT|Dry-Run|ROI)\b|<1ms/i
    for (const copy of [zh.settingsControlDesc, zh.settingsControlGuard1, en.settingsControlDesc, en.settingsControlGuard1]) {
      expect(copy).not.toMatch(jargonPattern)
    }
  })

  it('clears pendingOp on subscribeReset so an aborted in-flight mutation never permanently locks settings controls', async () => {
    const baseSettings: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }
    let resetListener: (() => void) | undefined
    let resolvePendingControl: ((view: ObservationSettingsView) => void) | undefined
    const setControlEnabled = vi.fn(
      (enabled: boolean, signal?: AbortSignal) => new Promise<ObservationSettingsView>((resolve, reject) => {
        resolvePendingControl = resolve
        signal?.addEventListener('abort', () => {
          reject(new Error('aborted by reset'))
        }, { once: true })
        if (enabled && signal === undefined) resolve({ ...baseSettings, enableControl: enabled })
      }),
    )
    const getSettings = vi.fn(async () => ({ ...baseSettings }))
    const revokeAllGlobal = vi.fn(async () => ({ ...baseSettings }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationSettingsPage
          t={formatZh as SettingsProps['t']}
          getSettings={getSettings}
          setControlEnabled={setControlEnabled}
          revokeAllGlobal={revokeAllGlobal}
          subscribeReset={(listener) => {
            resetListener = listener
            return () => { resetListener = undefined }
          }}
        />,
      )
    })

    const controlSwitch = container.querySelector<HTMLButtonElement>('[data-avenlo-settings-card="control"] button[role="switch"]')
    expect(controlSwitch).not.toBeNull()
    expect(controlSwitch?.disabled).toBe(false)

    // Start an in-flight control toggle mutation that disables the switch while pending.
    await act(async () => {
      controlSwitch?.click()
    })
    expect(setControlEnabled).toHaveBeenCalledTimes(1)
    expect(controlSwitch?.disabled).toBe(true)

    // Trigger stream reset while the first mutation is still unresolved.
    await act(async () => {
      resetListener?.()
    })
    // Wait for reload after epoch increment and verify controls are unlocked again.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const refreshedSwitch = container.querySelector<HTMLButtonElement>('[data-avenlo-settings-card="control"] button[role="switch"]')
    expect(refreshedSwitch).not.toBeNull()
    expect(refreshedSwitch?.disabled).toBe(false)
    // Late resolution of stale mutation must remain harmless.
    resolvePendingControl?.({ ...baseSettings, enableControl: true })
  })

  it.each(['light', 'dark'] as const)(
    'renders unavailable, grounding draft/discard, and saved states cleanly under %s theme',
    async (scheme) => {
      const prevScheme = document.documentElement.style.colorScheme
      document.documentElement.style.colorScheme = scheme
      try {
        // 1. Unavailable state (initial settings fetch rejected)
        root = createRoot(container)
        await act(async () => {
          root!.render(
            <ObservationSettingsPage
              t={formatZh as SettingsProps['t']}
              getSettings={async () => { throw new Error('service offline') }}
              setControlEnabled={async () => { throw new Error('offline') }}
              revokeAllGlobal={async () => { throw new Error('offline') }}
            />,
          )
        })
        await vi.waitFor(() => {
          expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh.settingsLoadFailed)
        })
        expect(container.querySelector('[data-avenlo-settings-card="grounding"]')).toBeNull()

        // 2. Draft + Discard + Saved states under active theme
        let state = {
          enableControl: true,
          ambientEnabled: false,
          ambientCategory: 'idle' as const,
          ambientPaused: true,
          activeObserveSessions: 0,
          activeControlSessions: 0,
          groundingEndpoint: 'http://127.0.0.1:8000/v1/chat/completions',
          groundingModel: 'UI-TARS-1.5-7B',
          coDriveEnabled: true,
          spotlightEnabled: true,
        }
        const setFeatureSettings = vi.fn(async (patch: Partial<typeof state>) => {
          state = { ...state, ...patch }
          return { ...state }
        })
        await act(async () => {
          root!.render(
            <ObservationSettingsPage
              key={`theme-${scheme}`}
              t={formatZh as SettingsProps['t']}
              getSettings={async () => ({ ...state })}
              setControlEnabled={async () => ({ ...state })}
              revokeAllGlobal={async () => ({ ...state })}
              setFeatureSettings={setFeatureSettings}
            />,
          )
        })
        const groundingCard = container.querySelector('[data-avenlo-settings-card="grounding"]')
        const endpointInput = groundingCard?.querySelector<HTMLInputElement>('[data-avenlo-grounding-endpoint]')
        const modelInput = groundingCard?.querySelector<HTMLInputElement>('[data-avenlo-grounding-model]')
        const saveBtn = groundingCard?.querySelector<HTMLButtonElement>('[data-avenlo-grounding-save]')
        assert(groundingCard && endpointInput && modelInput && saveBtn)
        expect(groundingCard.querySelector('[data-avenlo-grounding-discard]')).toBeNull()

        const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
        const valueSetter: unknown = valueDesc !== undefined ? Reflect.get(valueDesc, 'set') : undefined
        assert(typeof valueSetter === 'function')
        await act(async () => {
          Reflect.apply(valueSetter as (this: HTMLInputElement, val: string) => void, modelInput, ['UI-TARS-2-7B'])
          modelInput.dispatchEvent(new Event('input', { bubbles: true }))
        })
        expect(groundingCard.querySelector('[data-avenlo-grounding-draft]')?.textContent).toBe(zh.settingsGroundingDraft)
        const discardBtn = groundingCard.querySelector<HTMLButtonElement>('[data-avenlo-grounding-discard]')
        assert(discardBtn)
        expect(discardBtn.textContent).toBe(zh.settingsGroundingDiscardButton)

        // Discarding reverts input value and removes draft indicator/button.
        await act(async () => { discardBtn.click() })
        expect(modelInput.value).toBe('UI-TARS-1.5-7B')
        expect(groundingCard.querySelector('[data-avenlo-grounding-draft]')).toBeNull()
        expect(groundingCard.querySelector('[data-avenlo-grounding-discard]')).toBeNull()

        // Re-edit and save -> transitions cleanly from draft to saved.
        await act(async () => {
          Reflect.apply(
            valueSetter as (this: HTMLInputElement, val: string) => void,
            endpointInput,
            ['http://127.0.0.1:9010/v1/chat/completions'],
          )
          endpointInput.dispatchEvent(new Event('input', { bubbles: true }))
        })
        expect(groundingCard.querySelector('[data-avenlo-grounding-discard]')).not.toBeNull()
        await act(async () => { saveBtn.click() })
        expect(setFeatureSettings).toHaveBeenCalledWith(
          {
            groundingEndpoint: 'http://127.0.0.1:9010/v1/chat/completions',
            groundingModel: 'UI-TARS-1.5-7B',
          },
          expect.any(AbortSignal),
        )
        expect(groundingCard.querySelector('[data-avenlo-grounding-discard]')).toBeNull()
        expect(groundingCard.textContent).toContain(zh.settingsGroundingSavedNotice)
      } finally {
        document.documentElement.style.colorScheme = prevScheme
      }
    },
  )

  it('renders platform-aware shortcut keycaps without mixing Ctrl and ⌘', async () => {
    const baseSettings: ObservationSettingsView = {
      enableControl: false,
      ambientEnabled: false,
      ambientCategory: 'blind',
      ambientPaused: true,
      activeObserveSessions: 0,
      activeControlSessions: 0,
    }
    const platformDesc = Object.getOwnPropertyDescriptor(window.navigator, 'platform')
    const uaDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent')
    const setPlatform = (platform: string, userAgent: string): void => {
      Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true })
      Object.defineProperty(window.navigator, 'userAgent', { value: userAgent, configurable: true })
    }
    root = createRoot(container)
    try {
      setPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
      await act(async () => {
        root!.render(
          <ObservationSettingsPage
            key="mac-shortcut"
            t={formatZh as SettingsProps['t']}
            getSettings={async () => baseSettings}
            setControlEnabled={async () => baseSettings}
            revokeAllGlobal={async () => baseSettings}
          />,
        )
      })
      expect(container.querySelector('header kbd')?.textContent).toBe('⌘ + Shift + Space')

      setPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
      await act(async () => {
        root!.render(
          <ObservationSettingsPage
            key="win-shortcut"
            t={formatZh as SettingsProps['t']}
            getSettings={async () => baseSettings}
            setControlEnabled={async () => baseSettings}
            revokeAllGlobal={async () => baseSettings}
          />,
        )
      })
      expect(container.querySelector('header kbd')?.textContent).toBe('Ctrl + Shift + Space')
    } finally {
      if (platformDesc !== undefined) Object.defineProperty(window.navigator, 'platform', platformDesc)
      if (uaDesc !== undefined) Object.defineProperty(window.navigator, 'userAgent', uaDesc)
    }
  })
})
