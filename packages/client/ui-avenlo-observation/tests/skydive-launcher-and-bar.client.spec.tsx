// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import observationRemote from '@deepseek-ai/dsh-avenlo-observation/remote'
import type { ObservationSettingsView } from '@deepseek-ai/dsh-avenlo-observation/types'
import type { ObservationSessionStatus } from '../src/client/remote.ts'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  SkydiveFloatingBar,
  SkydiveLauncher,
  zh,
  type ObservationUiKey,
  type SkydiveVoiceBridge,
  type SkydiveVoicePhase,
} from '../src/client/index.ts'
import * as observationUi from '../src/client/index.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

type LauncherTranslate = ComponentProps<typeof SkydiveLauncher>['t']
const tZh: LauncherTranslate = (key: string) => (key in zh ? zh[key as ObservationUiKey] : key)

function makeSettings(
  enableControl: boolean,
  counts?: { readonly activeObserveSessions?: number; readonly activeControlSessions?: number },
): ObservationSettingsView {
  return {
    enableControl,
    ambientEnabled: false,
    ambientCategory: 'idle',
    ambientPaused: true,
    activeObserveSessions: counts?.activeObserveSessions ?? 0,
    activeControlSessions: counts?.activeControlSessions ?? 0,
  }
}

function createPushStream<T>(initial?: T): {
  readonly stream: RemoteStreamHandle<T, never>
  readonly push: (next: T) => void
} {
  let waiter: ((value: T | undefined) => void) | null = null
  const queue: T[] = initial === undefined ? [] : [initial]
  let ended = false
  return {
    stream: {
      send(): void {},
      end(): void {
        ended = true
        waiter?.(undefined)
        waiter = null
      },
      dispose(): void {
        ended = true
        waiter?.(undefined)
        waiter = null
      },
      async *[Symbol.asyncIterator](): AsyncIterator<T> {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift() as T
            continue
          }
          if (ended) return
          const next = await new Promise<T | undefined>((resolve) => {
            waiter = resolve
          })
          if (next === undefined) return
          yield next
        }
      },
    },
    push(next: T): void {
      if (ended) return
      if (waiter !== null) {
        const resolve = waiter
        waiter = null
        resolve(next)
      } else {
        queue.push(next)
      }
    },
  }
}

describe('SkydiveLauncher & SkydiveFloatingBar', () => {
  let container: HTMLDivElement
  let root: Root | undefined

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    if (root !== undefined) {
      await act(async () => { root?.unmount() })
      root = undefined
    }
    container.remove()
    vi.restoreAllMocks()
  })

  type Props = ComponentProps<typeof SkydiveLauncher>
  const bar = () => document.body.querySelector<HTMLElement>('[data-avenlo-skydive-bar]')
  const button = (name: 'launcher' | 'primary' | 'stop' | 'exit') => {
    const element = document.querySelector<HTMLButtonElement>('[data-avenlo-skydive-' + name + ']')
    if (!element) throw new Error('Missing Skydive ' + name)
    return element
  }
  const click = async (name: Parameters<typeof button>[0]) => {
    await act(async () => { button(name).click() })
  }
  const target = (id: string, running = false) => ({ id, running })

  async function mountCall(overrides: Partial<Props> = {}) {
    let phase: SkydiveVoicePhase = 'idle'
    const listeners = new Set<Parameters<SkydiveVoiceBridge['subscribe']>[0]>()
    const update = (next: SkydiveVoicePhase) => {
      phase = next
      for (const listener of listeners) listener(next)
    }
    const voice = {
      getPhase: () => phase,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      connect: vi.fn((_id?: string) => { update('listening') }),
      toggleMute: vi.fn((_id: string) => { update(phase === 'muted' ? 'listening' : 'muted') }),
      mute: vi.fn((_id: string) => { update('muted') }),
      stop: vi.fn(async (_id?: string) => { update('idle') }),
    } satisfies SkydiveVoiceBridge
    const stopTask = vi.fn(async (_id: string) => {})
    const revoke = vi.fn(async () => makeSettings(false))
    const release = vi.fn()
    let select!: (target: { id: string; running: boolean }) => void
    const stream = createPushStream<ObservationSettingsView>()
    await act(async () => {
      root = createRoot(container)
      root.render(<SkydiveLauncher
        t={tZh}
        getSettings={async () => makeSettings(true)}
        watchSettings={() => stream.stream}
        watchTarget={(listener) => { select = listener; listener(target('a')); return () => {} }}
        prepareControl={async () => {}}
        releaseControl={release}
        setControlEnabled={async enabled => makeSettings(enabled)}
        revokeAllGlobal={revoke}
        stopTask={stopTask}
        voice={voice}
        {...overrides}
      />)
    })
    await vi.waitFor(() => { expect(button('launcher').disabled).toBe(false) })
    return { voice, listeners, update, select, stream, stopTask, revoke, release }
  }

  it('opens one live call, keeps captions read-only, mutes on task stop and hangs up only on exit', async () => {
    let caption!: (text: string) => void
    const f = await mountCall({
      watchPreview: (_, notify) => { caption = notify; return () => {} },
    })
    await act(async () => { f.stream.push(makeSettings(true)) })
    expect(f.voice.connect).not.toHaveBeenCalled()
    expect(bar()).toBeNull()

    await click('launcher')
    expect(f.voice.connect).toHaveBeenCalledExactlyOnceWith('a')
    expect(button('launcher').getAttribute('aria-pressed')).toBe('true')
    expect(bar()?.dataset.voicePhase).toBe('listening')
    expect(bar()?.querySelector('input, textarea, [contenteditable], [data-avenlo-skydive-delivery]')).toBeNull()
    expect(bar()?.querySelector('[data-avenlo-skydive-stop]')).toBeNull()
    await act(async () => { caption('正在观察浏览器') })
    expect(bar()?.querySelector('[data-avenlo-skydive-caption]')?.textContent).toBe('正在观察浏览器')
    await act(async () => {
      bar()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      f.stream.push(makeSettings(true, { activeControlSessions: 1 }))
    })
    expect(f.voice.connect).toHaveBeenCalledOnce()
    expect(f.stopTask).not.toHaveBeenCalled()

    await click('primary')
    expect(button('primary').getAttribute('aria-pressed')).toBe('true')
    expect(bar()?.querySelector('[data-avenlo-skydive-caption]')).toBeNull()
    await click('primary')
    expect(button('primary').getAttribute('aria-pressed')).toBe('false')
    expect(f.voice.toggleMute.mock.calls).toEqual([['a'], ['a']])
    expect(f.voice.stop).not.toHaveBeenCalled()

    await act(async () => { f.select(target('a', true)) })
    await click('stop')
    expect(f.voice.mute).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.stopTask).toHaveBeenCalledExactlyOnceWith('a', expect.any(AbortSignal))
    expect(f.voice.stop).not.toHaveBeenCalled()
    expect(f.release).not.toHaveBeenCalled()
    expect(bar()?.dataset.voicePhase).toBe('muted')
    expect(f.voice.connect).toHaveBeenCalledOnce()
    await click('exit')
    expect(f.voice.stop).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.revoke).not.toHaveBeenCalled()
    expect(bar()).toBeNull()
    expect(f.listeners.size).toBe(0)
  })

  it('requires an explicit retry after a failed call and does not fall back to typing', async () => {
    const f = await mountCall()
    await click('launcher')
    await act(async () => { f.update('error'); f.stream.push(makeSettings(true)) })
    expect(f.voice.connect).toHaveBeenCalledOnce()
    expect(bar()?.querySelector('input, textarea, [contenteditable]')).toBeNull()
    expect(button('primary').getAttribute('aria-label')).toBe(zh.skydiveRetryCall)
    await click('primary')
    expect(f.voice.connect.mock.calls).toEqual([['a'], ['a']])
    expect(f.voice.toggleMute).not.toHaveBeenCalled()
    expect(bar()?.dataset.voicePhase).toBe('listening')
  })

  it('keeps a failed hangup and cancellation pinned to the old controller after switching views', async () => {
    const f = await mountCall()
    await click('launcher')
    f.voice.stop.mockRejectedValueOnce(new Error('stop not confirmed'))
    await click('exit')
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toContain(zh.skydiveExitFailed)
    expect(button('primary').disabled).toBe(true)
    expect(button('exit').disabled).toBe(false)
    expect(f.release).not.toHaveBeenCalled()
    await act(async () => { f.select(target('b', true)) })
    await click('exit')
    expect(f.stopTask.mock.calls.map(([id]) => id)).toEqual(['a', 'a'])
    expect(f.voice.stop.mock.calls).toEqual([['a'], ['a']])
    expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.revoke).not.toHaveBeenCalled()
    expect(bar()).toBeNull()
  })

  it('opens by shortcut, exits on double Escape, and stops if control is disabled externally', async () => {
    const f = await mountCall()
    const key = async (value: string, code = value) => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', {
          key: value, code, ctrlKey: code === 'Space', shiftKey: code === 'Space', bubbles: true,
        }))
      })
    }
    await key(' ', 'Space')
    expect(f.voice.connect).toHaveBeenCalledExactlyOnceWith('a')
    await key('Escape')
    expect(f.voice.stop).not.toHaveBeenCalled()
    await key('Escape')
    expect(f.revoke).toHaveBeenCalledOnce()
    expect(f.voice.stop).toHaveBeenCalledOnce()
    expect(bar()).toBeNull()
    await click('launcher')
    await act(async () => { f.stream.push(makeSettings(false)) })
    expect(f.voice.stop).toHaveBeenCalledTimes(2)
    expect(bar()).toBeNull()
  })

  it('cancels stale pending launches and keeps active Skydive sessions alive across sidebar chat switches until explicit exit', async () => {
    const opening = Promise.withResolvers<undefined>()
    const prepareControl = vi.fn(async (_id: string, _signal: AbortSignal) => {}).mockImplementationOnce(() => opening.promise)
    const f = await mountCall({ prepareControl })
    await click('launcher')
    await act(async () => { f.select(target('b')); f.select(target('a')); opening.resolve(undefined) })
    expect(prepareControl.mock.calls[0]?.[1].aborted).toBe(true)
    expect(f.voice.connect).not.toHaveBeenCalled()
    expect(bar()).toBeNull()
    await click('launcher')
    expect(f.voice.connect).toHaveBeenCalledExactlyOnceWith('a')
    // Switching main-view chat in sidebar MUST NOT tear down the active Skydive session
    await act(async () => { f.select(target('b', true)) })
    expect(f.voice.stop).not.toHaveBeenCalled()
    expect(bar()).not.toBeNull()
    expect(button('primary').disabled).toBe(false)
    // Explicit exit stops the session (holding ownership if stopTask fails once until confirmed)
    f.stopTask.mockRejectedValueOnce(new Error('not confirmed'))
    await click('exit')
    expect(f.voice.stop).toHaveBeenCalledExactlyOnceWith('a')
    expect(button('primary').disabled).toBe(true)
    await click('exit')
    expect(f.stopTask.mock.calls.map(([id]) => id)).toEqual(['a', 'a'])
    expect(f.revoke).not.toHaveBeenCalled()
    expect(f.voice.connect).toHaveBeenCalledOnce()
    expect(bar()).toBeNull()
    await click('launcher')
    expect(f.voice.connect).toHaveBeenLastCalledWith('b')
  })

  it('ignores an open response from a disconnected host and permits another attempt', async () => {
    let reset!: () => void
    const opening = Promise.withResolvers<undefined>()
    const prepareControl = vi.fn(async () => {}).mockImplementationOnce(() => opening.promise)
    const f = await mountCall({ prepareControl, subscribeReset: (listener) => { reset = listener; return () => {} } })
    await click('launcher')
    await act(async () => { reset() })
    await act(async () => { opening.resolve(undefined) })
    expect(bar()).toBeNull()
    expect(f.voice.connect).not.toHaveBeenCalled()
    await click('launcher')
    expect(prepareControl).toHaveBeenCalledTimes(2)
    expect(f.voice.connect).toHaveBeenCalledExactlyOnceWith('a')
    expect(bar()).not.toBeNull()
  })

  it('routes satellite controls only to the current call and never duplicates the web bar', async () => {
    type Bridge = NonNullable<Props['desktop']>
    let actOnDesktop!: Parameters<Bridge['subscribe']>[0]
    const sync = vi.fn(async (_state: Parameters<Bridge['sync']>[0]) => ({ available: true, shortcut: true }))
    const f = await mountCall({ desktop: { sync, subscribe: (listener) => { actOnDesktop = listener; return () => {} } } })
    await act(async () => { actOnDesktop({ type: 'toggle' }) })
    expect(f.voice.connect).toHaveBeenCalledExactlyOnceWith('a')
    expect(bar()).toBeNull()
    expect(sync.mock.calls.at(-1)?.[0]).toMatchObject({ enabled: true, sessionId: 'a', voicePhase: 'listening' })
    await act(async () => {
      actOnDesktop({ type: 'voice', sessionId: 'stale' })
      actOnDesktop({ type: 'stop', sessionId: 'stale' })
    })
    expect(f.voice.toggleMute).not.toHaveBeenCalled()
    expect(f.stopTask).not.toHaveBeenCalled()
    await act(async () => { actOnDesktop({ type: 'voice', sessionId: 'a' }) })
    await act(async () => { actOnDesktop({ type: 'stop', sessionId: 'a' }) })
    expect(f.voice.toggleMute).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.voice.mute).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.voice.stop).not.toHaveBeenCalled()
    await act(async () => { actOnDesktop({ type: 'exit' }) })
    expect(f.voice.stop).toHaveBeenCalledExactlyOnceWith('a')
    expect(f.voice.connect).toHaveBeenCalledOnce()
  })

  it('registers SkydiveLauncher in sidebar.footer.action (order 10) with zero duplicate composer toggle', async () => {
    const ctx = new Context()
    const ok = <T,>(value: T): Promise<RemoteResult<T>> => Promise.resolve({ ok: true, value })

    class AvenloObservationNamespace extends Service {
      readonly status = () => ok({ active: false, observeTargets: [], controlTargets: [], lastTarget: null, updatedAt: null })
      readonly watch = () => createPushStream().stream
      readonly revoke = () => ok({ active: false, observeTargets: [], controlTargets: [], lastTarget: null, updatedAt: null })
      readonly getSettings = () => ok(makeSettings(false))
      readonly watchSettings = () => createPushStream(makeSettings(false)).stream
      readonly setControlEnabled = (enabled: boolean) => ok(makeSettings(enabled))
      readonly setAmbientEnabled = () => ok({ active: false, observeTargets: [], controlTargets: [], lastTarget: null, updatedAt: null })
      readonly revokeAllGlobal = () => ok(makeSettings(false))
      constructor(owner: Context) {
        super(owner, 'remote:avenloObservation')
      }
    }

    class RemoteService extends Service {
      constructor() { super(ctx, 'remote') }
      async $mount(contribution: TypertRemoteContribution) {
        expect(contribution.package).toBe(observationRemote.package)
        const subFiber = ctx.plugin({
          name: 'remote:avenloObservation',
          apply(subCtx) {
            new AvenloObservationNamespace(subCtx)
          },
        })
        await subFiber
        return async () => { await subFiber.dispose() }
      }
    }

    new RemoteService()
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'conversation.input.right': { kind: 'list', scope: 'session' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)

    const fiber = ctx.plugin(observationUi)
    try {
      await fiber
      await vi.waitFor(() => {
        const footerEntries = slots.entries('sidebar.footer.action')
        const entry = footerEntries.find(item => item.options.id === 'avenlo-skydive-launcher')
        expect(entry?.component).toBe(SkydiveLauncher)
        expect(entry?.options.order).toBe(10)
        expect(slots.entries('conversation.input.right').find(item => item.options.id === 'avenlo-computer-control')).toBeUndefined()
      })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('calls releaseControl at most once on chat-switch abort or open timeout', async () => {
    // 1. Chat-switch abort during in-flight open (both resolve-after-abort and reject-after-abort)
    const switchResolve = Promise.withResolvers<undefined>()
    const switchReject = Promise.withResolvers<undefined>()
    const timeoutHang = Promise.withResolvers<undefined>()
    const prepareControl = vi.fn(async (_id: string, _signal: AbortSignal) => {})
      .mockImplementationOnce(() => switchResolve.promise)
      .mockImplementationOnce(() => switchReject.promise)
      .mockImplementationOnce(() => timeoutHang.promise)

    const f = await mountCall({ prepareControl })

    await click('launcher')
    await act(async () => { f.select(target('b')) })
    expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
    await act(async () => { switchResolve.resolve(undefined) })
    expect(f.release).toHaveBeenCalledExactlyOnceWith('a')

    // Second attempt: reject-after-abort on chat switch
    f.release.mockClear()
    await click('launcher')
    await act(async () => { f.select(target('a')) })
    expect(f.release).toHaveBeenCalledExactlyOnceWith('b')
    await act(async () => { switchReject.reject(new Error('aborted')) })
    expect(f.release).toHaveBeenCalledExactlyOnceWith('b')

    // 2. Open timeout (AbortSignal.timeout) followed by late settlement must still releaseControl once
    f.release.mockClear()
    const timeoutController = new AbortController()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeoutController.signal)
    try {
      await click('launcher')
      await act(async () => { timeoutController.abort(new DOMException('Timeout', 'TimeoutError')) })
      expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
      await act(async () => { timeoutHang.resolve(undefined) })
      expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('isolates 60Hz voice level updates to the cloud leaf without re-rendering SkydiveLauncher', async () => {
    let phase: SkydiveVoicePhase = 'idle'
    const listeners = new Set<Parameters<SkydiveVoiceBridge['subscribe']>[0]>()
    const emit = (nextPhase: SkydiveVoicePhase, level = 0) => {
      phase = nextPhase
      for (const listener of listeners) listener(nextPhase, level)
    }
    const voice: SkydiveVoiceBridge = {
      getPhase: () => phase,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      connect: vi.fn(() => { emit('listening', 0.1) }),
      toggleMute: vi.fn(),
      mute: vi.fn(),
      stop: vi.fn(async () => { emit('idle', 0) }),
    }
    const translateSpy = vi.fn(tZh)
    await act(async () => {
      root = createRoot(container)
      root.render(<SkydiveLauncher
        t={translateSpy}
        getSettings={async () => makeSettings(true)}
        watchTarget={(listener) => { listener(target('a')); return () => {} }}
        prepareControl={async () => {}}
        setControlEnabled={async enabled => makeSettings(enabled)}
        revokeAllGlobal={async () => makeSettings(false)}
        voice={voice}
      />)
    })
    await vi.waitFor(() => { expect(button('launcher').disabled).toBe(false) })
    await click('launcher')
    expect(bar()).not.toBeNull()

    translateSpy.mockClear()
    const cloudEl = bar()?.querySelector<HTMLElement>('[title="' + zh.skydiveMoveBar + '"]')
    expect(cloudEl).not.toBeNull()
    await act(async () => {
      for (let i = 1; i <= 20; i += 1) {
        emit('listening', i * 0.04)
      }
    })
    // 20 rapid voice level frames must update the cloud CSS var without re-rendering SkydiveLauncher or SkydiveFloatingBar.
    expect(translateSpy).not.toHaveBeenCalled()
    expect(cloudEl?.style.getPropertyValue('--level')).toBe('0.8')
  })

  it('clamps SkydiveFloatingBar vertical drag from measured bar and caption height', async () => {
    const prevHeight = window.innerHeight
    const prevSetPointerCaptureDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'setPointerCapture')
    const prevRaf = window.requestAnimationFrame
    const prevCaf = window.cancelAnimationFrame
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true })
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { value: vi.fn(), configurable: true, writable: true })
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    window.cancelAnimationFrame = () => {}

    try {
      root = createRoot(container)
      await act(async () => {
        root!.render(
          <SkydiveFloatingBar
            enabled
            state={{
              enabled: true,
              sessionId: 'avenlo-skydive-drag-test',
              voicePhase: 'listening',
              running: false,
              controlling: false,
              liveVision: false,
              questionPending: false,
              voiceLevel: 0,
              caption: 'hello',
              busy: false,
              mediaState: 'audio_only',
            }}
            onMicrophone={() => {}}
            onStop={() => {}}
            onExit={() => {}}
            t={tZh}
          />,
        )
      })
      const pill = bar()
      if (!pill) throw new Error('Expected floating bar')
      const captionEl = pill.querySelector<HTMLElement>('[data-avenlo-skydive-caption]')?.parentElement
      if (!captionEl) throw new Error('Expected caption element')
      vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue({
        x: 100, y: 8, left: 100, top: 8, right: 300, bottom: 128, width: 200, height: 120, toJSON: () => ({}),
      })
      vi.spyOn(captionEl, 'getBoundingClientRect').mockReturnValue({
        x: 100, y: 133, left: 100, top: 133, right: 300, bottom: 173, width: 200, height: 40, toJSON: () => ({}),
      })

      // extent = 120 (bar) + 5 (gap) + 40 (caption) = 165
      // maxDy = 400 - 8 (top) - 8 (bottom) - 165 = 219
      const startEvent = new Event('pointerdown', { bubbles: true })
      Object.assign(startEvent, { button: 0, clientX: 200, clientY: 20, pointerId: 1 })
      const moveEvent = new Event('pointermove', { bubbles: true })
      Object.assign(moveEvent, { clientX: 200, clientY: 999, pointerId: 1 })
      await act(async () => {
        pill.dispatchEvent(startEvent)
        pill.dispatchEvent(moveEvent)
      })
      expect(pill.style.getPropertyValue('--max-dy')).toBe('219px')
      expect(pill.style.getPropertyValue('--dy')).toBe('219px')
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: prevHeight, configurable: true })
      if (prevSetPointerCaptureDesc !== undefined) {
        Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', prevSetPointerCaptureDesc)
      }
      window.requestAnimationFrame = prevRaf
      window.cancelAnimationFrame = prevCaf
    }
  })

  it('wires mediaState and liveVision from SkydiveLauncher into SkydiveFloatingBar badge', async () => {
    const accessStream = createPushStream<ObservationSessionStatus>()
    await mountCall({
      watchAccess: () => accessStream.stream,
    })

    await click('launcher')
    const mediaBadge = () => bar()?.querySelector<HTMLElement>('[data-avenlo-skydive-media]')
    expect(bar()?.dataset.mediaState).toBe('audio_only')
    expect(bar()?.dataset.liveVision).toBeUndefined()
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaAudioOnly)

    await act(async () => {
      accessStream.push({
        active: true,
        observeTargets: ['Browser'],
        controlTargets: [],
        lastTarget: 'Browser',
        updatedAt: null,
        liveVisionActive: true,
      })
    })
    expect(bar()?.dataset.mediaState).toBe('video_unavailable')
    expect(bar()?.dataset.liveVision).toBeUndefined()
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaUnavailable)

    await act(async () => {
      accessStream.push({
        active: true,
        observeTargets: ['Browser'],
        controlTargets: [],
        lastTarget: 'Browser',
        updatedAt: null,
        liveVisionActive: true,
        mediaState: 'video_unavailable',
      })
    })
    expect(bar()?.dataset.mediaState).toBe('video_unavailable')
    expect(bar()?.dataset.liveVision).toBeUndefined()
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaUnavailable)

    await act(async () => {
      accessStream.push({
        active: true,
        observeTargets: ['Browser'],
        controlTargets: [],
        lastTarget: 'Browser',
        updatedAt: null,
        liveVisionActive: true,
        mediaState: 'live_video',
      })
    })
    expect(bar()?.dataset.mediaState).toBe('live_video')
    expect(bar()?.dataset.liveVision).toBe('true')
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaLiveVideo)

    await act(async () => {
      accessStream.push({
        active: true,
        observeTargets: ['Browser'],
        controlTargets: [],
        lastTarget: 'Browser',
        updatedAt: null,
        liveVisionActive: true,
        mediaState: 'low_fps_video',
      })
    })
    expect(bar()?.dataset.mediaState).toBe('low_fps_video')
    expect(bar()?.dataset.liveVision).toBe('true')
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaLowFps)

    await act(async () => {
      accessStream.push({
        active: false,
        observeTargets: [],
        controlTargets: [],
        lastTarget: null,
        updatedAt: null,
        liveVisionActive: false,
        mediaState: 'audio_only',
      })
    })
    expect(bar()?.dataset.mediaState).toBe('audio_only')
    expect(bar()?.dataset.liveVision).toBeUndefined()
    expect(mediaBadge()?.textContent).toBe(zh.skydiveMediaAudioOnly)
  })

  it('renders live video badge on SkydiveFloatingBar when liveVision is true even without explicit mediaState', async () => {
    root = createRoot(container)
    await act(async () => {
      root!.render(
        <SkydiveFloatingBar
          enabled
          state={{
            enabled: true,
            sessionId: 'avenlo-skydive-media-fallback',
            voicePhase: 'listening',
            running: false,
            controlling: false,
            liveVision: true,
            questionPending: false,
            voiceLevel: 0,
            busy: false,
          }}
          onMicrophone={() => {}}
          onStop={() => {}}
          onExit={() => {}}
          t={tZh}
        />,
      )
    })
    expect(bar()?.dataset.liveVision).toBe('true')
    expect(bar()?.dataset.mediaState).toBe('live_video')
    expect(bar()?.querySelector('[data-avenlo-skydive-media]')?.textContent).toBe(zh.skydiveMediaLiveVideo)
  })

  it('force-dismisses the floating bar on persistent exit failure (2nd click) or failed emergency double-Esc so Skydive never locks the screen', async () => {
    const f = await mountCall()
    await click('launcher')
    expect(bar()).not.toBeNull()

    // 1st click fails -> bar stays open with exit-failed alert so user can retry cleanly
    f.stopTask.mockRejectedValue(new Error('host wedged'))
    f.voice.stop.mockRejectedValue(new Error('voice hangup wedged'))
    await click('exit')
    expect(bar()?.querySelector('[role="alert"]')?.textContent).toContain(zh.skydiveExitFailed)
    expect(f.release).not.toHaveBeenCalled()

    // 2nd click still fails -> triggers best-effort global revoke AND force-dismisses bar + surfaces main-window alert
    await click('exit')
    expect(bar()).toBeNull()
    expect(f.revoke).toHaveBeenCalled()
    expect(f.release).toHaveBeenCalledExactlyOnceWith('a')
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(zh.skydiveExitFailed)

    // Emergency double-Esc on a newly opened session also force-dismisses even when revocation/cancel rejects
    f.stopTask.mockRejectedValue(new Error('still wedged'))
    f.voice.stop.mockRejectedValue(new Error('still wedged'))
    f.revoke.mockRejectedValueOnce(new Error('revoke failed'))
    const f2 = await mountCall({
      stopTask: vi.fn(async () => { throw new Error('wedged') }),
      revokeAllGlobal: vi.fn(async () => { throw new Error('revoke failed') }),
    })
    await click('launcher')
    expect(bar()).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
    })
    expect(bar()).toBeNull()
    expect(f2.release).toHaveBeenCalledExactlyOnceWith('a')
  })
})
