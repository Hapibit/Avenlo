// @vitest-environment jsdom
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { playReminderPcm, resetReminderAudioContext } from '../src/client/todo-reminder-client.ts'
import type { PetPageInjected } from '../src/client/types.ts'
import { createWebPetLayoutController } from '../src/client/web-pet-carrier-layout.ts'
import { petFixture } from './fixture.client.ts'

function isPetPageInjected(value: unknown): value is PetPageInjected {
  if (value === null || typeof value !== 'object') return false
  const hooks: unknown = Reflect.get(value, 'hooks')
  return typeof Reflect.get(value, 'selectPet') === 'function' && hooks !== null && typeof hooks === 'object'
}

async function flush() {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}

describe('cold-start autoplay & scoped MutationObserver regressions', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await resetReminderAudioContext()
    document.body.innerHTML = ''
  })

  it('rejects suspended browser audio immediately without user activation while keeping invalid audio check intact', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window.navigator, 'userActivation', {
      configurable: true,
      value: { hasBeenActive: false, isActive: false },
    })

    class SuspendedAudioContext {
      state = 'suspended'
      destination = {}
      createBuffer() { return { getChannelData: () => new Float32Array(1) } }
      createBufferSource() {
        return { buffer: null, onended: null, connect: () => {}, start: () => {}, stop: () => {}, disconnect: () => {} }
      }
      resume = vi.fn(() => new Promise<void>(() => {}))
      close = vi.fn(async () => {})
    }
    vi.stubGlobal('AudioContext', SuspendedAudioContext)

    await expect(playReminderPcm('', new AbortController().signal)).rejects.toThrow('invalid reminder audio')
    await expect(playReminderPcm('AAA=', new AbortController().signal)).rejects.toThrow('Audio context did not start')
  })

  it('skips cold-start greeting synthesis/error log when browser lacks user activation', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36')
    Object.defineProperty(window.navigator, 'userActivation', {
      configurable: true,
      value: { hasBeenActive: false, isActive: false },
    })

    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)

    const alpha: PetView = {
      ...petFixture(),
      enabled: true,
      profile: { ...petFixture().profile, voiceBroadcast: true },
      appearance: { id: 'fish', version: '1', revision: 1, actions: [] },
    }
    const synthesizeSpeech = vi.fn(async () => ({ ok: true as const, value: 'AAA=' }))
    const owner = {
      watch: vi.fn(async function* (signal: AbortSignal) {
        yield alpha
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }),
      watchPets: vi.fn(async function* (signal: AbortSignal) {
        yield { revision: 1, pets: [{ petId: 'avenlo-pet', name: '小鱼', placement: alpha.placement }] }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }),
      watchPet: vi.fn(async function* (_petId: string, signal: AbortSignal) {
        yield alpha
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }),
      configure: vi.fn(async () => ({ ok: true as const, value: alpha })),
      importAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true as const, value: null })),
      configurePet: vi.fn(async () => ({ ok: true as const, value: alpha })),
      importPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
      catalogPet: vi.fn(async () => ({ ok: true as const, value: { id: 'fish', version: '1', revision: 1, actions: [], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } } })),
      assetPet: vi.fn(),
      confirmPetAppearance: vi.fn(async () => ({ ok: true as const, value: alpha })),
      rendererPetReady: vi.fn(async () => ({
        ok: true as const,
        value: {
          ...alpha,
          startupGreeting: {
            greetingId: 'startup-greeting',
            generation: 2,
            text: '早安，准备开始吧！',
            expiresAt: Date.now() + 10_000,
          },
        },
      })),
      rendererPetDetached: vi.fn(async () => ({ ok: true as const, value: alpha })),
      reportPet: vi.fn(async () => ({ ok: true as const, value: 'ok' as const })),
      playPet: vi.fn(),
      stopPet: vi.fn(async () => ({ ok: true as const, value: null })),
      sendInput: vi.fn(async (_s: SessionId, _t: string, requestId: string) => ({
        ok: true as const,
        value: { queued: true as const, requestId },
      })),
      synthesizeSpeech,
    }
    ctx.provide('remote:avenloPet', owner as never)
    ctx.provide('sessions', {
      create: vi.fn(async () => SessionId('shared-session')),
      list: {
        getSnapshot: () => ({ byId: { 'shared-session': { id: SessionId('shared-session'), retainedBy: { mainView: 1 } } } }),
        subscribe: () => () => {},
      },
    } as never)
    ctx.provide('avenloVoice', {
      sessionOf: vi.fn(() => ({
        snapshot: { phase: 'idle' },
        subscribe: (listener: (s: { phase: string }) => void) => { listener({ phase: 'idle' }); return () => {} },
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        interrupt: vi.fn(),
        toggleMute: vi.fn(),
      })),
      stopFence: { state: 'clear', stop: vi.fn(async () => {}), retry: vi.fn(async () => {}) },
    } as never)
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

    ctx.provide('remote:avenloCompanion', {
      watchExpression: async function* (signal: AbortSignal) {
        yield { silent: false }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      },
    } as never)

    const listeners = new Set<(event: PetDesktopEvent) => void>()
    let ownerToken: string | null = null
    const desktop: PetDesktopApi = {
      currentOwner: () => ownerToken,
      claimOwner: vi.fn(async () => { ownerToken = 'owner-1'; return { ownerToken } }),
      open: vi.fn<PetDesktopApi['open']>(async req => ({ generation: req.generation })),
      hide: vi.fn(async () => {}),
      present: vi.fn(async () => {}),
      activate: vi.fn(async () => {}),
      discard: vi.fn(async () => {}),
      command: vi.fn(async () => {}),
      notice: vi.fn(async () => {}),
      focusMainWindow: vi.fn(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((l) => {
        listeners.add(l)
        return () => { listeners.delete(l) }
      }),
    }

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const fiber = ctx.plugin({ inject: [...inject], apply: c => mountPetUi(c, [], desktop) })
      await fiber
      await flush()
      for (const listener of [...listeners]) {
        listener({
          type: 'ready',
          petId: 'avenlo-pet',
          generation: 2,
          ...(ownerToken === null ? {} : { ownerToken }),
        })
      }
      await flush()
      for (const listener of [...listeners]) {
        listener({
          type: 'prepared',
          petId: 'avenlo-pet',
          generation: 2,
          requestId: 'resume:1',
          appearanceRevision: 1,
          ok: true,
          ...(ownerToken === null ? {} : { ownerToken }),
        })
      }
      await flush()
      for (const listener of [...listeners]) {
        listener({
          type: 'activated',
          petId: 'avenlo-pet',
          generation: 2,
          requestId: 'resume:1',
          appearanceRevision: 1,
          ...(ownerToken === null ? {} : { ownerToken }),
        })
      }
      await flush()
      for (const listener of [...listeners]) {
        listener({
          type: 'sleep-state',
          petId: 'avenlo-pet',
          generation: 2,
          sleeping: false,
          ...(ownerToken === null ? {} : { ownerToken }),
        })
        listener({
          type: 'visibility-state',
          petId: 'avenlo-pet',
          generation: 2,
          visible: true,
          ...(ownerToken === null ? {} : { ownerToken }),
        })
      }
      await flush()

      expect(synthesizeSpeech).not.toHaveBeenCalled()
      const startupErrors = errorSpy.mock.calls.filter(
        ([msg]) => typeof msg === 'string' && msg.startsWith('[avenlo-pet] startup speech'),
      )
      expect(startupErrors).toEqual([])
      expect(desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        text: '早安，准备开始吧！',
        priority: 'interactive',
      }))
      const entry = ctx.slots.entriesOfSlot('settings.section')[0]
      const injected: unknown = entry?.inject?.()
      if (!isPetPageInjected(injected)) throw new Error('missing pet settings injection')
      expect(injected.hooks.startupGreetingStatus.getSnapshot()['avenlo-pet']).toBe('skipped')
      await fiber.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never observes document.body with subtree: true and ignores streaming chat DOM mutations', async () => {
    const observeCalls: Array<{ target: Node; options: MutationObserverInit | undefined }> = []
    const NativeObserver = globalThis.MutationObserver
    class SpyMutationObserver extends NativeObserver {
      override observe(target: Node, options?: MutationObserverInit): void {
        observeCalls.push({ target, options })
        super.observe(target, options)
      }
    }
    vi.stubGlobal('MutationObserver', SpyMutationObserver)

    const appFrame = document.createElement('div')
    const centerCol = document.createElement('div')
    const chatFlow = document.createElement('div')
    centerCol.appendChild(chatFlow)
    appFrame.appendChild(centerCol)
    const rightCol = document.createElement('div')
    rightCol.setAttribute('data-rightbar-col', '')
    appFrame.appendChild(rightCol)
    document.body.appendChild(appFrame)

    const onLayoutChange = vi.fn()
    const controller = createWebPetLayoutController(() => false, onLayoutChange)
    try {
      const badBodySubtree = observeCalls.filter(
        c => c.target === document.body && c.options?.subtree === true,
      )
      expect(badBodySubtree).toEqual([])

      onLayoutChange.mockClear()
      for (let i = 0; i < 50; i++) {
        const token = document.createElement('span')
        token.textContent = `tok-${i}`
        chatFlow.appendChild(token)
      }
      await Promise.resolve()
      await Promise.resolve()
      expect(onLayoutChange).not.toHaveBeenCalled()
    } finally {
      controller.dispose()
    }
  })
})
