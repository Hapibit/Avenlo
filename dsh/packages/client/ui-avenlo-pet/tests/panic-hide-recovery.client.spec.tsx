// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { en, NS, zh } from '../src/client/locales.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import type { PetPageInjected } from '../src/client/types.ts'
import { petFixture } from './fixture.ts'

afterEach(cleanup)

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function unusedGlobalSource(): never {
  throw new Error('PetPage does not read this global runtime source')
}

function isPetPageInjected(value: unknown): value is PetPageInjected {
  if (value === null || typeof value !== 'object') return false
  const hooks: unknown = Reflect.get(value, 'hooks')
  return typeof Reflect.get(value, 'selectPet') === 'function' && hooks !== null && typeof hooks === 'object'
}

function pageFixture(overrides?: Partial<PetPageProps>, viewOverrides?: Partial<PetView>) {
  const view: PetView = {
    ...petFixture(),
    appearance: { id: 'fish', version: '1', revision: 1, actions: [] },
    ...viewOverrides,
  }
  const configure = vi.fn<PetPageProps['configure']>(async patch => ({
    ...view,
    revision: view.revision + 1,
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
  }))
  const props: PetPageProps = {
    desktopAvailable: true,
    previewAsset: vi.fn(),
    importBuiltinPetAppearance: vi.fn(async () => view),
    usePanelInfo: unusedGlobalSource,
    useRemoteAccess: unusedGlobalSource,
    useSessions: unusedGlobalSource,
    useSessionStatus: unusedGlobalSource,
    useSessionRetainInfo: unusedGlobalSource,
    useSessionAccess: unusedGlobalSource,
    useWorkspaces: unusedGlobalSource,
    useWorkspaceAccess: unusedGlobalSource,
    useResource: unusedGlobalSource,
    close: vi.fn(),
    usePetView: select => select(view),
    useDesktopError: select => select(false),
    useStartupGreetingStatus: select => select({}),
    previewStartupGreeting: vi.fn(async () => {}),
    usePetCollection: select => select(undefined),
    useCollectionStatus: select => select('legacy'),
    useSelectedPet: select => select(undefined),
    selectPet: vi.fn(),
    retryCollection: vi.fn(),
    addPet: vi.fn(async () => ({ petId: 'pet-new' })),
    removePet: vi.fn(async () => {}),
    configurePet: vi.fn(async () => view),
    importPetAppearance: vi.fn(async () => view),
    playPet: vi.fn(),
    stopPet: vi.fn(async () => null),
    t: translate,
    configure,
    importAppearance: vi.fn<PetPageProps['importAppearance']>(async () => view),
    play: vi.fn<PetPageProps['play']>(),
    stop: vi.fn<PetPageProps['stop']>(async () => null),
    ...overrides,
  }
  return { view, props, configure }
}

async function flushFrames(): Promise<void> {
  for (let index = 0; index < 40; index++) await Promise.resolve()
}

function createPushStream<T>(signal: AbortSignal, initial?: T): {
  iterator: AsyncIterable<T>
  push: (value: T) => void
} {
  const queue: T[] = initial === undefined ? [] : [initial]
  let wake: (() => void) | undefined
  const onAbort = () => { wake?.() }
  signal.addEventListener('abort', onAbort)
  return {
    push(value: T) {
      queue.push(value)
      wake?.()
    },
    iterator: {
      async *[Symbol.asyncIterator]() {
        try {
          while (!signal.aborted) {
            const next = queue.shift()
            if (next !== undefined) {
              yield next
            } else {
              await new Promise<void>((resolve) => { wake = resolve })
            }
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      },
    },
  }
}

async function mountFixture(options?: {
  readonly companionExpression?: {
    readonly initial?: { readonly silent: boolean; readonly moodLabel?: string }
    readonly setSilent?: (silent: boolean, signal?: AbortSignal) => Promise<unknown>
    readonly onWatchStart?: () => { readonly silent: boolean; readonly moodLabel?: string } | undefined
  }
}) {
  const ctx = new Context()
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    $mount = vi.fn(async () => () => {})
  }
  new Remote()
  ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
  const view: PetView = {
    ...petFixture(),
    enabled: true,
    appearance: { id: 'fish', version: '1', revision: 1, actions: [] },
  }
  const owner = {
    watch: vi.fn((signal: AbortSignal) => createPushStream(signal, view).iterator),
    catalog: vi.fn(async (_id: string, _version: string) => ({
      ok: true as const,
      value: { id: 'fish', version: '1', revision: 1, actions: [], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } },
    })),
    configure: vi.fn(async () => ({ ok: true as const, value: view })),
    importAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
    play: vi.fn(),
    stop: vi.fn(async () => ({ ok: true as const, value: null })),
    asset: vi.fn(),
    confirmAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
    rendererReady: vi.fn(async () => ({ ok: true as const, value: view })),
    rendererDetached: vi.fn(async () => ({ ok: true as const, value: null })),
    report: vi.fn(async () => ({ ok: true as const, value: 'ok' as const })),
    listTodos: vi.fn(async () => ({ ok: true as const, value: [] })),
    addTodo: vi.fn(),
    updateTodo: vi.fn(),
    removeTodo: vi.fn(),
    sendInput: vi.fn(),
  }
  ctx.provide('remote.avenloPet', owner as never)
  ctx.provide('sessions', { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } as never)
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [] }) } } as never)
  ctx.provide('uiWorkspace', { openSession: vi.fn() } as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  class Resources extends Service {
    constructor() { super(ctx, 'resources') }
    register = vi.fn(() => () => {})
  }
  new Resources()
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  let pushExpression: ((frame: { readonly silent: boolean; readonly moodLabel?: string }) => void) | undefined
  if (options?.companionExpression !== undefined) {
    ctx.provide('remote.avenloCompanion', {
      watchExpression(signal: AbortSignal) {
        const seed = options.companionExpression?.onWatchStart
          ? options.companionExpression.onWatchStart()
          : options.companionExpression?.initial
        const s = createPushStream(signal, seed)
        pushExpression = s.push
        return s.iterator
      },
      ...(options.companionExpression.setSilent === undefined ? {} : {
        setSilent: options.companionExpression.setSilent,
      }),
    } as never)
  }

  const listeners = new Set<(event: PetDesktopEvent) => void>()
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async request => ({ generation: request.generation })),
    hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
    present: vi.fn<PetDesktopApi['present']>(async () => {}),
    activate: vi.fn<PetDesktopApi['activate']>(async () => {}),
    discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
    command: vi.fn<PetDesktopApi['command']>(async () => {}),
    notice: vi.fn<PetDesktopApi['notice']>(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }),
  }

  const emitDesktop = (event: PetDesktopEvent): void => {
    for (const listener of [...listeners]) listener(event)
  }

  const getInjected = (): PetPageInjected => {
    const entry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
    const injected: unknown = entry?.inject?.()
    if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
    return injected
  }

  return {
    ctx,
    desktop,
    emitDesktop,
    getInjected,
    pushExpression: (frame: { readonly silent: boolean; readonly moodLabel?: string }) => {
      if (pushExpression === undefined) throw new Error('companion expression watch not attached')
      pushExpression(frame)
    },
  }
}

describe('Pet silent-hide recovery UX', () => {
  it('shows the silence-hidden notice in PetPage when panicHidden is true and invokes resumeFromPanicSilence on click', () => {
    const panicHidden = createSnapshotStore<boolean>(true)
    const resumeFromPanicSilence = vi.fn()
    const { props } = pageFixture({ panicHidden, resumeFromPanicSilence }, { enabled: true })

    render(<PetPage {...props} />)

    const notice = screen.getByText(zh.panicHiddenNotice)
    expect(notice.closest('section')).toBe(screen.getByText(zh.configTitle).closest('section'))
    expect(en.panicHiddenNotice.length).toBeGreaterThan(0)
    expect(en.resumeFromPanicSilence.length).toBeGreaterThan(0)

    const resumeBtn = screen.getByRole('button', { name: zh.resumeFromPanicSilence })
    fireEvent.click(resumeBtn)
    expect(resumeFromPanicSilence).toHaveBeenCalledTimes(1)

    act(() => {
      panicHidden.set(false)
    })
    expect(screen.queryByText(zh.panicHiddenNotice)).toBeNull()
    expect(screen.queryByRole('button', { name: zh.resumeFromPanicSilence })).toBeNull()
  })

  it('awaits configure({ enabled: true }) before invoking resumeFromPanicSilence and skips unmute when configure fails', async () => {
    const panicHidden = createSnapshotStore<boolean>(true)
    const resumeFromPanicSilence = vi.fn()
    let resolveConfigure!: (value: PetView) => void
    const pendingConfigure = new Promise<PetView>((resolve) => { resolveConfigure = resolve })
    const { view, props, configure } = pageFixture({ panicHidden, resumeFromPanicSilence }, { enabled: false })
    configure.mockImplementationOnce(() => pendingConfigure)

    const rendered = render(<PetPage {...props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.show }))
    })

    expect(configure).toHaveBeenCalledWith({ enabled: true }, 3, expect.any(AbortSignal))
    expect(resumeFromPanicSilence).not.toHaveBeenCalled()

    await act(async () => {
      resolveConfigure({ ...view, revision: view.revision + 1, enabled: true })
      await pendingConfigure
    })
    expect(resumeFromPanicSilence).toHaveBeenCalledTimes(1)
    rendered.unmount()

    // When configure({ enabled: true }) rejects (e.g. revision conflict), global silence must stay muted.
    const failedResume = vi.fn()
    const failedCase = pageFixture({ panicHidden, resumeFromPanicSilence: failedResume }, { enabled: false })
    failedCase.configure.mockRejectedValueOnce(new Error('revision conflict'))
    const failedRendered = render(<PetPage {...failedCase.props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.show }))
    })
    expect(failedCase.configure).toHaveBeenCalledWith({ enabled: true }, 3, expect.any(AbortSignal))
    expect(failedResume).not.toHaveBeenCalled()
    expect(screen.getByText('revision conflict')).toBeTruthy()
    failedRendered.unmount()

    // Clicking hide while panicHidden is true should NOT unmute global silence.
    const hideResume = vi.fn()
    const hideCase = pageFixture({ panicHidden, resumeFromPanicSilence: hideResume }, { enabled: true })
    const hideRendered = render(<PetPage {...hideCase.props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.hide }))
    })
    expect(hideCase.configure).toHaveBeenCalledWith({ enabled: false }, 3, expect.any(AbortSignal))
    expect(hideResume).not.toHaveBeenCalled()
    hideRendered.unmount()

    // Clicking show when panicHidden is false should NOT invoke resumeFromPanicSilence.
    const clearStore = createSnapshotStore<boolean>(false)
    const clearResume = vi.fn()
    const clearCase = pageFixture({ panicHidden: clearStore, resumeFromPanicSilence: clearResume }, { enabled: false })
    render(<PetPage {...clearCase.props} />)
    expect(screen.queryByRole('button', { name: zh.resumeFromPanicSilence })).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.show }))
    })
    expect(clearCase.configure).toHaveBeenCalledWith({ enabled: true }, 3, expect.any(AbortSignal))
    expect(clearResume).not.toHaveBeenCalled()
  })

  it('updates mountPetUi panicHidden store on avenlo:panic-hide-pet and dispatches avenlo:panic-toggle { muted: false } on resumeFromPanicSilence', async () => {
    const f = await mountFixture()
    const toggleDetails: unknown[] = []
    const onToggle = (event: Event) => {
      toggleDetails.push((event as CustomEvent<unknown>).detail)
    }
    window.addEventListener('avenlo:panic-toggle', onToggle)
    try {
      const fiber = f.ctx.plugin({
        inject: [...inject],
        apply: ctx => mountPetUi(ctx, [], f.desktop),
      })
      await fiber
      await flushFrames()

      f.emitDesktop({ type: 'ready', generation: 2 })
      await flushFrames()
      f.emitDesktop({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
      await flushFrames()
      f.emitDesktop({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
      await flushFrames()

      const injected = f.getInjected()
      expect(injected.panicHidden).toBeDefined()
      expect(injected.resumeFromPanicSilence).toBeTypeOf('function')
      expect(injected.panicHidden?.getSnapshot()).toBe(false)

      const snapshots: boolean[] = []
      const unsubscribe = injected.panicHidden!.subscribe(() => {
        snapshots.push(injected.panicHidden!.getSnapshot())
      })

      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
      expect(injected.panicHidden?.getSnapshot()).toBe(true)
      expect(snapshots).toEqual([true])
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'panic-hide',
        hidden: true,
      }))

      void injected.resumeFromPanicSilence?.()
      expect(toggleDetails).toEqual([{ muted: false }])

      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: false } }))
      expect(injected.panicHidden?.getSnapshot()).toBe(false)
      expect(snapshots).toEqual([true, false])
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'panic-hide',
        hidden: false,
      }))

      unsubscribe()
      await fiber.dispose()
    } finally {
      window.removeEventListener('avenlo:panic-toggle', onToggle)
      await f.ctx.fiber.dispose()
    }
  })

  it('hydrates panicHidden from startup companion silent state and ignores unchanged silent=false mood updates during in-flight panic hide', async () => {
    const f = await mountFixture({
      companionExpression: { initial: { silent: true, moodLabel: '静默中' } },
    })
    try {
      const fiber = f.ctx.plugin({
        inject: [...inject],
        apply: ctx => mountPetUi(ctx, [], f.desktop),
      })
      await fiber
      await flushFrames()

      const injected = f.getInjected()
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      // Host leaves silent mode -> panicHidden clears.
      f.pushExpression({ silent: false, moodLabel: '平静' })
      await flushFrames()
      expect(injected.panicHidden?.getSnapshot()).toBe(false)

      // Panic hide fires while setSilent(true) is still in flight; an unrelated mood frame with silent=false must not clobber panicHidden.
      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      f.pushExpression({ silent: false, moodLabel: '认真' })
      await flushFrames()
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('replays panic-hide to the desktop carrier once activated when startup watchExpression yields silent=true before activation', async () => {
    const f = await mountFixture({
      companionExpression: { initial: { silent: true, moodLabel: '静默中' } },
    })
    try {
      const fiber = f.ctx.plugin({
        inject: [...inject],
        apply: ctx => mountPetUi(ctx, [], f.desktop),
      })
      await fiber
      await flushFrames()

      const injected = f.getInjected()
      expect(injected.panicHidden?.getSnapshot()).toBe(true)
      expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'panic-hide' }))

      f.emitDesktop({ type: 'ready', generation: 2 })
      await flushFrames()
      f.emitDesktop({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
      await flushFrames()
      f.emitDesktop({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
      await flushFrames()

      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'panic-hide',
        generation: 2,
        hidden: true,
      }))

      // Leaving silent mode later un-hides the same activated generation.
      f.pushExpression({ silent: false, moodLabel: '平静' })
      await flushFrames()
      expect(injected.panicHidden?.getSnapshot()).toBe(false)
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'panic-hide',
        generation: 2,
        hidden: false,
      }))

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })

  it('P0-3C: resumeFromPanicSilence falls back to direct companion.setSilent(false), returns Promise<boolean>, and surfaces failures in PetPage', async () => {
    const setSilent = vi.fn(async (silent: boolean) => ({ ok: true as const, value: { silent } }))
    const f = await mountFixture({
      companionExpression: { initial: { silent: true, moodLabel: '静默中' }, setSilent },
    })
    try {
      const fiber = f.ctx.plugin({
        inject: [...inject],
        apply: ctx => mountPetUi(ctx, [], f.desktop),
      })
      await fiber
      await flushFrames()

      const injected = f.getInjected()
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      const ok = await (injected.resumeFromPanicSilence as (() => Promise<boolean>))()
      expect(ok).toBe(true)
      expect(setSilent).toHaveBeenCalledWith(false, expect.any(AbortSignal))
      expect(injected.panicHidden?.getSnapshot()).toBe(false)

      // Direct companion failure rejects so PetPage can alert instead of failing silently.
      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
      setSilent.mockRejectedValueOnce(new Error('companion offline'))
      await expect((injected.resumeFromPanicSilence as (() => Promise<boolean>))()).rejects.toThrow('companion offline')
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }

    // PetPage surfaces role="alert" when resumeFromPanicSilence rejects or resolves false.
    const panicHidden = createSnapshotStore<boolean>(true)
    const failingResume = vi.fn(async () => { throw new Error('unmute rpc failed') })
    const { props } = pageFixture({ panicHidden, resumeFromPanicSilence: failingResume }, { enabled: true })
    const rendered = render(<PetPage {...props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.resumeFromPanicSilence }))
    })
    expect(screen.getAllByRole('alert').some(el => el.textContent?.includes('unmute rpc failed'))).toBe(true)
    expect(screen.getByText(zh.resumeFromPanicSilenceFailed)).toBeTruthy()
    expect(en.resumeFromPanicSilenceFailed.length).toBeGreaterThan(0)
    rendered.unmount()

    const falseResume = vi.fn(async () => false)
    const falseCase = pageFixture({ panicHidden, resumeFromPanicSilence: falseResume }, { enabled: true })
    render(<PetPage {...falseCase.props} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.resumeFromPanicSilence }))
    })
    expect(screen.getByText(zh.resumeFromPanicSilenceFailed)).toBeTruthy()
  })

  it('P1-6: watchExpression reconnect reconciles first frame { silent: false } to clear stale panicHiddenStore = true', async () => {
    let streamCount = 0
    const f = await mountFixture({
      companionExpression: {
        onWatchStart: () => {
          streamCount += 1
          return { silent: false, moodLabel: streamCount === 1 ? '平静' : '重连恢复' }
        },
      },
    })
    try {
      const fiber = f.ctx.plugin({
        inject: [...inject],
        apply: ctx => mountPetUi(ctx, [], f.desktop),
      })
      await fiber
      await flushFrames()

      const injected = f.getInjected()
      expect(injected.panicHidden?.getSnapshot()).toBe(false)

      // Stale local panicHidden becomes true before reconnect.
      window.dispatchEvent(new CustomEvent('avenlo:panic-hide-pet', { detail: { hidden: true } }))
      expect(injected.panicHidden?.getSnapshot()).toBe(true)

      // Host connection resets and fresh watchExpression stream opens with authoritative { silent: false }.
      f.ctx.emit('connection/reset')
      await flushFrames()
      expect(streamCount).toBe(2)
      expect(injected.panicHidden?.getSnapshot()).toBe(false)

      await fiber.dispose()
    } finally {
      await f.ctx.fiber.dispose()
    }
  })
})
