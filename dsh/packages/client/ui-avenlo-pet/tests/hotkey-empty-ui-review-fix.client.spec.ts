import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PetDesktopApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { describe, expect, it, vi } from 'vitest'
import { inject, mountPetUi } from '../src/client/mount.ts'
import type { PetPageInjected } from '../src/client/types.ts'
import { petFixture } from './fixture.client.ts'

function isPetPageInjected(value: unknown): value is PetPageInjected {
  if (value === null || typeof value !== 'object') return false
  const hooks: unknown = Reflect.get(value, 'hooks')
  return typeof Reflect.get(value, 'selectPet') === 'function' && hooks !== null && typeof hooks === 'object'
}

async function flushFrames(): Promise<void> {
  for (let index = 0; index < 40; index++) await Promise.resolve()
}

function createPushStream<T>(signal: AbortSignal, initial: T): {
  iterator: AsyncIterable<T>
  push(value: T): void
} {
  const queue: T[] = [initial]
  let wake: (() => void) | undefined
  signal.addEventListener('abort', () => { wake?.() }, { once: true })
  return {
    push(value: T) {
      queue.push(value)
      wake?.()
    },
    iterator: {
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) {
          const next = queue.shift()
          if (next !== undefined) {
            yield next
          } else {
            await new Promise<void>((resolve) => { wake = resolve })
          }
        }
      },
    },
  }
}

async function createMountHarness(initialView: PetView) {
  const ctx = new Context()
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    $mount = vi.fn(async () => () => {})
  }
  new Remote()
  ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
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

  let ownerToken: string | null = null
  const setVoiceHotkey = vi.fn(async (_hotkey: string) => {})
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
    hide: vi.fn(async () => {}),
    present: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    currentOwner: () => ownerToken,
    claimOwner: async () => {
      ownerToken = 'owner-hotkey-test'
      return { ownerToken }
    },
    setVoiceHotkey,
  }

  const petStreams: Array<{ push(value: PetView): void }> = []
  const setProactiveSettings = vi.fn(async (req: {
    petId?: string
    enabled?: boolean
    vibePreset?: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy'
    voiceEnabled?: boolean
    voiceHotkey?: string
  }) => ({
    ok: true as const,
    value: {
      ok: true,
      enabled: req.enabled ?? false,
      vibePreset: req.vibePreset ?? 'quiet-companion',
      ambientSightEnabled: false,
      voiceEnabled: req.voiceEnabled ?? false,
      voiceHotkey: req.voiceHotkey ?? '',
      dailyTurnsUsed: 0,
      dailyTokensUsed: 0,
      dailyMaxTurns: 10,
      dailyMaxTokens: 20000,
    },
  }))

  const owner = {
    configure: vi.fn(async () => ({ ok: true as const, value: initialView })),
    configurePet: vi.fn(async () => ({ ok: true as const, value: initialView })),
    watch: vi.fn(),
    watchPets: (signal: AbortSignal) => createPushStream(signal, {
      revision: 1,
      pets: [{ petId: 'avenlo-pet', name: initialView.profile.name, placement: initialView.placement }],
    }).iterator,
    watchPet: (_petId: string, signal: AbortSignal) => {
      const s = createPushStream(signal, initialView)
      petStreams.push(s)
      return s.iterator
    },
    importAppearance: vi.fn(),
    importPetAppearance: vi.fn(),
    play: vi.fn(),
    playPet: vi.fn(),
    stop: vi.fn(),
    stopPet: vi.fn(),
    setProactiveSettings,
  }
  ctx.provide('remote:avenloPet', owner as never)

  return { ctx, desktop, setVoiceHotkey, petStreams }
}

describe('ui-avenlo-pet voiceHotkey empty string stays disabled without bouncing to Alt+Space', () => {
  it('keeps voiceHotkey disabled on initial watch frame when voiceHotkey is empty string', async () => {
    const view = petFixture()
    view.profile.proactiveChat = {
      enabled: true,
      vibePreset: 'quiet-companion',
      voiceEnabled: true,
      voiceHotkey: '',
    }
    const { ctx, desktop, setVoiceHotkey } = await createMountHarness(view)
    try {
      await ctx.plugin({ inject: [...inject], apply: c => mountPetUi(c, [], desktop) })
      await flushFrames()
      expect(setVoiceHotkey).toHaveBeenCalledWith('')
      expect(setVoiceHotkey).not.toHaveBeenCalledWith('Alt+Space')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not bounce back to Alt+Space when watchPet replays empty voiceHotkey after disabling', async () => {
    const view = petFixture()
    view.profile.proactiveChat = {
      enabled: true,
      vibePreset: 'quiet-companion',
      voiceEnabled: true,
      voiceHotkey: 'Alt+Space',
    }
    const { ctx, desktop, setVoiceHotkey, petStreams } = await createMountHarness(view)
    try {
      await ctx.plugin({ inject: [...inject], apply: c => mountPetUi(c, [], desktop) })
      await flushFrames()
      expect(setVoiceHotkey).toHaveBeenCalledTimes(1)
      expect(setVoiceHotkey).toHaveBeenNthCalledWith(1, 'Alt+Space')

      const entry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
      const injected: unknown = entry?.inject?.()
      if (!isPetPageInjected(injected) || injected.setProactiveSettings === undefined) {
        throw new Error('missing pet settings setProactiveSettings injection')
      }
      await injected.setProactiveSettings(
        { petId: 'avenlo-pet', voiceHotkey: '' },
        new AbortController().signal,
      )
      expect(setVoiceHotkey).toHaveBeenCalledTimes(2)
      expect(setVoiceHotkey).toHaveBeenNthCalledWith(2, '')

      const disabledFrame: PetView = {
        ...view,
        revision: view.revision + 1,
        profile: {
          ...view.profile,
          proactiveChat: {
            ...view.profile.proactiveChat,
            voiceHotkey: '',
          },
        },
      }
      for (const stream of petStreams) stream.push(disabledFrame)
      await flushFrames()

      expect(setVoiceHotkey).toHaveBeenCalledTimes(2)
      expect(setVoiceHotkey.mock.calls.map(([hotkey]) => hotkey)).toEqual(['Alt+Space', ''])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('defaults omitted voiceHotkey to Alt+Space', async () => {
    const view = petFixture()
    view.profile.proactiveChat = {
      enabled: true,
      vibePreset: 'quiet-companion',
      voiceEnabled: true,
    }
    const { ctx, desktop, setVoiceHotkey } = await createMountHarness(view)
    try {
      await ctx.plugin({ inject: [...inject], apply: c => mountPetUi(c, [], desktop) })
      await flushFrames()
      expect(setVoiceHotkey).toHaveBeenCalledTimes(1)
      expect(setVoiceHotkey).toHaveBeenCalledWith('Alt+Space')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
