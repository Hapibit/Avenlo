// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import practiceRemote from '@deepseek-ai/dsh-avenlo-practice/remote'
import type { ObservationUiStatus } from '@deepseek-ai/dsh-avenlo-observation/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ObservationCapsule,
  zh,
  type ObservationCapsuleInjected,
  type ObservationUiKey,
} from '../src/client/index.ts'
import * as observationUi from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type CapsuleProps = ComponentProps<typeof ObservationCapsule>

function formatZh(key: ObservationUiKey, params?: Readonly<Record<string, string | number>>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

function createPushStream(initial: ObservationUiStatus) {
  const queue: ObservationUiStatus[] = [initial]
  let wake: (() => void) | null = null
  let closed = false

  const handle: RemoteStreamHandle<ObservationUiStatus, never> = {
    send(_item: never): void {},
    end(): void {
      closed = true
      wake?.()
    },
    dispose(): void {
      closed = true
      wake?.()
    },
    async *[Symbol.asyncIterator]() {
      while (!closed || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          wake = null
          continue
        }
        const next = queue.shift()
        if (next !== undefined) yield next
      }
    },
  }

  return {
    handle,
    push(frame: ObservationUiStatus): void {
      queue.push(frame)
      wake?.()
    },
  }
}

function assertCapsuleInjected(value: unknown): asserts value is ObservationCapsuleInjected {
  assert(typeof value === 'object' && value !== null)
  assert('status' in value && typeof value.status === 'function')
  assert('watch' in value && typeof value.watch === 'function')
  assert('revoke' in value && typeof value.revoke === 'function')
}

describe('@deepseek-ai/dsh-client-ui-avenlo-observation', () => {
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

  it('mounts observationRemote via ctx.inject(["remote.avenloObservation"]) and disposes cleanly in reverse order', async () => {
    const ctx = new Context()
    const events: string[] = []
    const idle: ObservationUiStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
    }
    const statusMock = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idle }))
    const watchMock = vi.fn(() => createPushStream(idle).handle)
    const revokeMock = vi.fn(async (): Promise<RemoteResult<ObservationUiStatus>> => ({ ok: true, value: idle }))

    class AvenloObservationNamespace extends Service {
      readonly status = statusMock
      readonly watch = watchMock
      readonly revoke = revokeMock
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
      constructor() {
        super(ctx, 'remote')
      }
      async $mount(contribution: TypertRemoteContribution) {
        events.push(`mount:${contribution.package}`)
        const practice = contribution.package === practiceRemote.package
        const nsFiber = ctx.plugin({
          name: practice ? 'remote.avenloPractice' : 'remote.avenloObservation',
          apply(subCtx) {
            if (practice) new AvenloPracticeNamespace(subCtx)
            else new AvenloObservationNamespace(subCtx)
          },
        })
        await nsFiber
        return async () => {
          events.push(`dispose:${contribution.package}`)
          await nsFiber.dispose()
        }
      }
    }

    new RemoteService()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    try {
      const fiber = ctx.plugin(observationUi)
      await fiber
      await vi.waitFor(() => {
        expect(events).toEqual([`mount:${observationRemote.package}`, `mount:${practiceRemote.package}`])
      })

      let uninjectedErr: unknown
      const probe = ctx.plugin({
        inject: ['remote'],
        apply(probeCtx) {
          try {
            void probeCtx.remote.avenloObservation
          } catch (err) {
            uninjectedErr = err
          }
        },
      })
      await probe
      await probe.dispose()
      expect(uninjectedErr).toBeInstanceOf(Error)
      expect((uninjectedErr as Error).message).toContain('cannot get property "remote.avenloObservation" without inject')

      const entry = ctx.slots.entries('conversation.session.header.utilities')
        .find(item => item.component === ObservationCapsule)
      expect(entry).toBeDefined()
      expect(entry?.options).toMatchObject({ id: 'avenlo-observation-capsule', order: -12 })
      expect(ctx.slots.entries('conversation.session.header.utilities').some(item => item.options.id === 'avenlo-practice-capsule'))
        .toBe(true)

      const injected = Reflect.apply(entry!.inject!, undefined, [])
      assertCapsuleInjected(injected)
      await injected.revoke('sess-obs-1')
      expect(revokeMock).toHaveBeenCalledWith('sess-obs-1', undefined)

      await fiber.dispose()
      expect(events).toEqual([
        `mount:${observationRemote.package}`,
        `mount:${practiceRemote.package}`,
        `dispose:${practiceRemote.package}`,
        `dispose:${observationRemote.package}`,
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stays hidden when inactive (including ambientEnabled or connection loss), displays observe vs control tiers live, and immediately revokes on Stop click', async () => {
    const idle: ObservationUiStatus = {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
      ambientEnabled: true,
      ambientCategory: 'other',
      ambientPaused: false,
    }
    const streamController = createPushStream(idle)
    const statusFn = vi.fn(async () => idle)
    const watchFn = vi.fn(() => streamController.handle)
    const revokeFn = vi.fn(async () => ({ ...idle, ambientEnabled: false }))

    root = createRoot(container)
    await act(async () => {
      root!.render(
        <ObservationCapsule
          sessionId={SessionId('sess-privacy')}
          t={formatZh as CapsuleProps['t']}
          status={statusFn}
          watch={watchFn}
          revoke={revokeFn}
        />,
      )
    })

    // Initially hidden when no grants are active (even with ambientEnabled: true)
    expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
    expect(container.querySelector('[data-avenlo-ambient-capsule]')).toBeNull()
    expect(container.textContent).toBe('')

    // Transition 1: active read-only observation on VS Code
    await act(async () => {
      streamController.push({
        active: true,
        observeTargets: ['Visual Studio Code'],
        controlTargets: [],
        lastTarget: 'Visual Studio Code',
        updatedAt: '2026-11-17T03:10:00.000Z',
      })
      await Promise.resolve()
    })
    const observeCapsule = container.querySelector('[data-avenlo-observation-capsule="observe"]')
    expect(observeCapsule).not.toBeNull()
    expect(observeCapsule?.textContent).toContain('正在观察：Visual Studio Code')

    await act(async () => {
      streamController.push({
        active: true,
        observeTargets: ['screen', 'screen:2'],
        controlTargets: [],
        lastTarget: 'screen:2',
        updatedAt: null,
      })
    })
    expect(observeCapsule?.textContent).toContain('正在观察：屏幕 2')

    await act(async () => {
      streamController.push({
        active: true,
        observeTargets: ['screen', 'screen:2', 'screen:all'],
        controlTargets: [],
        lastTarget: 'screen:2',
        updatedAt: null,
      })
    })
    expect(observeCapsule?.textContent).toContain('正在观察：全部屏幕')

    // Transition 2: elevated Tier 2 control grant on screen
    await act(async () => {
      streamController.push({
        active: true,
        observeTargets: ['Visual Studio Code'],
        controlTargets: ['screen'],
        lastTarget: 'screen',
        updatedAt: '2026-11-17T03:11:00.000Z',
      })
      await Promise.resolve()
    })
    const controlCapsule = container.querySelector('[data-avenlo-observation-capsule="control"]')
    expect(controlCapsule).not.toBeNull()
    expect(controlCapsule?.textContent).toContain('已开启控制授权：主屏幕')

    // One-click Stop button revokes grants and hides the capsule immediately
    const stopBtn = controlCapsule!.querySelector('button')
    expect(stopBtn).not.toBeNull()
    expect(stopBtn?.textContent).toBe(zh.stopButton)
    expect(stopBtn?.title).toBe(zh.stopTitle)
    expect(controlCapsule?.getAttribute('role')).toBe('status')
    await act(async () => {
      stopBtn!.click()
    })
    expect(revokeFn).toHaveBeenCalledWith('sess-privacy', expect.any(AbortSignal))
    expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
  })

  it('keeps the confirmed grant visible when revocation fails', async () => {
    const active: ObservationUiStatus = {
      active: true, observeTargets: ['screen'], controlTargets: [],
      lastTarget: 'screen', updatedAt: '2026-11-19T00:00:00.000Z',
    }
    const stream = createPushStream(active)
    const revoke = vi.fn().mockRejectedValue(new Error('fixture lost the revoke response'))
    root = createRoot(container)
    await act(async () => {
      root!.render(<ObservationCapsule
        sessionId={SessionId('sess-revoke-failure')}
        t={formatZh as CapsuleProps['t']}
        status={async () => active}
        watch={() => stream.handle}
        revoke={revoke}
      />)
    })
    const button = container.querySelector<HTMLButtonElement>('[data-avenlo-observation-capsule] button')
    assert(button)
    await act(async () => { button.click() })
    expect(container.querySelector('[data-avenlo-observation-capsule]')).not.toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('撤销授权失败')
    expect(button.disabled).toBe(false)
  })

  it('reopens an ended watch and updates the grant from the replacement stream', async () => {
    vi.useFakeTimers()
    try {
      const active: ObservationUiStatus = {
        active: true, observeTargets: ['screen'], controlTargets: [],
        lastTarget: 'screen', updatedAt: '2026-11-19T00:00:00.000Z',
      }
      const idle: ObservationUiStatus = {
        active: false, observeTargets: [], controlTargets: [],
        lastTarget: null, updatedAt: null,
      }
      const first = createPushStream(active), replacement = createPushStream(idle)
      const watch = vi.fn()
        .mockReturnValueOnce(first.handle)
        .mockReturnValue(replacement.handle)
      root = createRoot(container)
      await act(async () => {
        root!.render(<ObservationCapsule
          sessionId={SessionId('sess-reconnect')}
          t={formatZh as CapsuleProps['t']}
          status={async () => active}
          watch={watch}
          revoke={async () => idle}
        />)
      })
      await act(async () => {
        first.handle.end()
        await vi.advanceTimersByTimeAsync(250)
      })
      expect(watch).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues reconnecting past 3 disconnects with capped 15s backoff and reconnects immediately on window online', async () => {
    vi.useFakeTimers()
    const removeListenerSpy = vi.spyOn(window, 'removeEventListener')
    try {
      const active: ObservationUiStatus = {
        active: true, observeTargets: ['screen'], controlTargets: [],
        lastTarget: 'screen', updatedAt: '2026-11-19T00:00:00.000Z',
      }
      const idle: ObservationUiStatus = {
        active: false, observeTargets: [], controlTargets: [],
        lastTarget: null, updatedAt: null,
      }
      // Make performance.now() static within short disconnects so attempt increments 0 -> 1 -> 2 -> 3 -> 4 -> 5
      vi.spyOn(performance, 'now').mockReturnValue(1_000)

      const s0 = createPushStream(active)
      const s1 = createPushStream(active)
      const s2 = createPushStream(active)
      const s3 = createPushStream(active)
      const s4 = createPushStream(active)
      const s5 = createPushStream(idle)
      const watch = vi.fn()
        .mockReturnValueOnce(s0.handle)
        .mockReturnValueOnce(s1.handle)
        .mockReturnValueOnce(s2.handle)
        .mockReturnValueOnce(s3.handle)
        .mockReturnValueOnce(s4.handle)
        .mockReturnValue(s5.handle)

      root = createRoot(container)
      await act(async () => {
        root!.render(<ObservationCapsule
          sessionId={SessionId('sess-retry-forever')}
          t={formatZh as CapsuleProps['t']}
          status={async () => active}
          watch={watch}
          revoke={async () => idle}
        />)
      })
      expect(watch).toHaveBeenCalledTimes(1)

      // Disconnect #1 -> retry after 250ms
      await act(async () => {
        s0.handle.end()
        await vi.advanceTimersByTimeAsync(250)
      })
      expect(watch).toHaveBeenCalledTimes(2)

      // Disconnect #2 -> retry after 1000ms
      await act(async () => {
        s1.handle.end()
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(watch).toHaveBeenCalledTimes(3)

      // Disconnect #3 -> retry after 4000ms
      await act(async () => {
        s2.handle.end()
        await vi.advanceTimersByTimeAsync(4000)
      })
      expect(watch).toHaveBeenCalledTimes(4)

      // Disconnect #4 -> still retries after capped 15_000ms (attempt 3 -> index 3)
      await act(async () => {
        s3.handle.end()
        await vi.advanceTimersByTimeAsync(14_999)
      })
      expect(watch).toHaveBeenCalledTimes(4)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(watch).toHaveBeenCalledTimes(5)

      // Disconnect #5 -> while waiting in 15_000ms backoff, window 'online' immediately triggers observe(0)
      await act(async () => {
        s4.handle.end()
        await Promise.resolve()
      })
      expect(watch).toHaveBeenCalledTimes(5)
      await act(async () => {
        window.dispatchEvent(new Event('online'))
        await Promise.resolve()
      })
      expect(watch).toHaveBeenCalledTimes(6)
      expect(container.querySelector('[data-avenlo-observation-capsule]')).toBeNull()
      expect(container.textContent).toBe('')

      act(() => {
        root?.unmount()
        root = undefined
      })
      expect(removeListenerSpy).toHaveBeenCalledWith('online', expect.any(Function))
    } finally {
      removeListenerSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('prevents duplicate revoke calls on rapid double-click via stoppingRef guard', async () => {
    const active: ObservationUiStatus = {
      active: true,
      observeTargets: ['screen'],
      controlTargets: [],
      lastTarget: 'screen',
      updatedAt: '2026-11-30T00:00:00.000Z',
    }
    let resolveRevoke: ((next: ObservationUiStatus) => void) | undefined
    const revoke = vi.fn(() => new Promise<ObservationUiStatus>((resolve) => { resolveRevoke = resolve }))
    const stream = createPushStream(active)
    const sessionId = SessionId('sess-double-stop')

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <ObservationCapsule
          sessionId={sessionId}
          t={formatZh as CapsuleProps['t']}
          status={vi.fn(async () => active)}
          watch={() => stream.handle}
          revoke={revoke}
        />,
      )
    })

    const stopBtn = container.querySelector<HTMLButtonElement>('button')
    if (!stopBtn) throw new Error('missing stop button')
    act(() => {
      stopBtn.click()
      stopBtn.click()
    })
    expect(revoke).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRevoke?.({ ...active, active: false })
      await Promise.resolve()
    })
    await act(async () => {
      stream.handle.dispose()
      await Promise.resolve()
    })
  })

  it('surfaces unavailable warning and retry action when initial status and watch both fail before first frame', async () => {
    const status = vi.fn(async () => { throw new Error('initial status offline') })
    const watch = vi.fn(async function* (): AsyncIterable<ObservationUiStatus> {
      yield* []
      throw new Error('initial stream offline')
    })
    const sessionId = SessionId('sess-initial-offline')

    root = createRoot(container)
    await act(async () => {
      root?.render(
        <ObservationCapsule
          sessionId={sessionId}
          t={formatZh as CapsuleProps['t']}
          status={status}
          watch={() => Object.assign(watch(), { send() {}, end() {}, dispose() {} })}
          revoke={vi.fn(async () => ({
            active: false,
            observeTargets: [],
            controlTargets: [],
            lastTarget: null,
            updatedAt: null,
          }))}
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    const capsule = container.querySelector('[data-avenlo-observation-capsule="unavailable"]')
    expect(capsule).not.toBeNull()
    expect(container.textContent).toContain(zh.statusUnavailable)
    const retryBtn = container.querySelector<HTMLButtonElement>('button')
    expect(retryBtn?.textContent).toBe(zh.settingsRetryButton)
    expect(retryBtn?.getAttribute('title')).toBe(zh.settingsRetryButton)
    expect(retryBtn?.getAttribute('aria-label')).toBe(zh.settingsRetryButton)
  })

  it('keeps the emergency stop button non-shrinking while ellipsizing status text on narrow viewports', () => {
    const cssSource = readFileSync(
      resolve(import.meta.dirname, '../src/client/ObservationCapsule.module.css'),
      'utf8',
    )
    const statusTextBlock = cssSource.match(/\.statusText\s*\{[^}]+\}/)?.[0] ?? ''
    const stopBtnBlock = cssSource.match(/\.stopBtn\s*\{[^}]+\}/)?.[0] ?? ''
    expect(statusTextBlock).toContain('min-width: 0')
    expect(statusTextBlock).toContain('overflow: hidden')
    expect(statusTextBlock).toContain('text-overflow: ellipsis')
    expect(stopBtnBlock).toContain('flex-shrink: 0')
    expect(stopBtnBlock).toContain('white-space: nowrap')
  })
})
