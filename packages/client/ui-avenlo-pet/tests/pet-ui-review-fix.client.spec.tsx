// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetActionMeta, PetAsset, PetCommandId, PetId, PetView, PlaybackId } from '@deepseek-ai/dsh-avenlo-pet/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { en, NS, zh } from '../src/client/locales.ts'
import { PetCustomAppearanceRow } from '../src/client/PetAppearanceRows.tsx'
import { PetPage } from '../src/client/PetPage.tsx'
import { createPetBubbleController } from '../src/client/web-pet-carrier-bubble.ts'
import {
  getRightbarAvoidanceWidthFromDom,
  resolveBubblePlacement,
} from '../src/client/web-pet-carrier-geometry.ts'
import { petFixture } from './fixture.client.ts'
import { createTestPetPageProps } from './test-pet-page-props.client.ts'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}

function mkRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height }),
  }
}

const petId = (value: string): PetId => brandString<PetId>(value)
const playbackId = (value: string): PlaybackId => brandString<PlaybackId>(value)
const commandId = (value: string): PetCommandId => brandString<PetCommandId>(value)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async (ticks = 6): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

describe('V-02: pet bubble avoids open right sidebar', () => {
  it('shrinks bubble right boundary by rightbarWidth for above and side placements', () => {
    // Pet sits to the left of an open 360px rightbar on a 1280px viewport (usable right edge = 908px).
    // Centered bubble would span [682, 962], overlapping rightbar [920, 1280]; fix aligns right -> [604, 884].
    const above = resolveBubblePlacement({
      rootRect: mkRect(760, 560, 124, 140),
      spriteRect: mkRect(772, 570, 100, 120),
      composerRect: undefined,
      heroRect: undefined,
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
      rightbarWidth: 360,
    })
    expect(above.placement).toBeUndefined()
    expect(above.align).toBe('right')

    // When composer sits above the pet, side-right would enter the 360px rightbar -> picks side-left.
    const side = resolveBubblePlacement({
      rootRect: mkRect(620, 520, 200, 160),
      spriteRect: mkRect(650, 530, 140, 140),
      composerRect: mkRect(240, 360, 620, 150),
      heroRect: undefined,
      bubbleWidth: 280,
      bubbleHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
      rightbarWidth: 360,
    })
    expect(side.placement).toBe('side-left')

    // When a dragged pet's right edge reaches into the rightbar margin, bubble shifts to side-left clear of rightbar.
    const draggedNearRightbar = resolveBubblePlacement({
      rootRect: mkRect(820, 500, 120, 140),
      spriteRect: mkRect(830, 510, 100, 120),
      composerRect: undefined,
      heroRect: undefined,
      bubbleWidth: 260,
      bubbleHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
      rightbarWidth: 360,
    })
    expect(draggedNearRightbar.placement).toBe('side-left')
    expect(820 + 120 - (draggedNearRightbar.sideRightPx ?? 0)).toBeLessThanOrEqual(1280 - 360 - 12)
  })

  it('measures open rightbar dynamically from DOM inside createPetBubbleController', () => {
    const prevWidth = window.innerWidth
    const prevHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 })

    const frame = document.createElement('div')
    const rightbarCol = document.createElement('div')
    rightbarCol.setAttribute('data-rightbar-col', '')
    rightbarCol.getBoundingClientRect = () => mkRect(920, 0, 360, 800)
    const panel = document.createElement('div')
    panel.setAttribute('data-sidebar-right-panel', 'push')
    panel.setAttribute('data-sidebar-right-open', 'true')
    panel.getBoundingClientRect = () => mkRect(920, 0, 360, 800)
    rightbarCol.appendChild(panel)
    frame.appendChild(rightbarCol)

    const parent = document.createElement('div')
    parent.getBoundingClientRect = () => mkRect(760, 560, 124, 140)
    const hitbox = document.createElement('div')
    hitbox.className = 'avenlo-web-pet-hitbox'
    hitbox.getBoundingClientRect = () => mkRect(772, 570, 100, 120)
    parent.appendChild(hitbox)
    document.body.append(frame, parent)

    const bubbleCtrl = createPetBubbleController({
      petId: 'avenlo-pet',
      copy: zh,
      slotState: {
        generation: 1,
        visible: true,
        sleeping: false,
        speaking: false,
        callSpeaking: false,
        workState: 'idle',
        currentClipName: 'idle',
        activeCommandId: undefined,
      },
      isDisposed: () => false,
      hasSlot: () => true,
      isPanicHidden: () => false,
      emit: vi.fn(),
      emitWithOwner: vi.fn(),
      openChatBar: vi.fn(),
      openDock: vi.fn(),
      scheduleCloseDock: vi.fn(),
      playClipAndReturnToBase: vi.fn(),
    })
    parent.appendChild(bubbleCtrl.element)

    try {
      expect(getRightbarAvoidanceWidthFromDom()).toBe(360)
      bubbleCtrl.show('测试气泡避让右栏')
      expect(bubbleCtrl.element.dataset.align).toBe('right')

      panel.setAttribute('data-sidebar-right-open', 'false')
      expect(getRightbarAvoidanceWidthFromDom()).toBe(0)
      bubbleCtrl.syncPlacement()
      expect(bubbleCtrl.element.dataset.align).toBeUndefined()
    } finally {
      bubbleCtrl.dispose()
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevHeight })
    }
  })
})

describe('V-07: disabled delete pet button stays disabled with a single pet', () => {
  it('renders the delete button disabled when only one pet remains', () => {
    const view = petFixture()
    const darkThemeSnapshot = { active: { colorScheme: 'dark' as const } }
    function useDarkTheme<T>(selector: (snapshot: never) => T): T {
      return selector(darkThemeSnapshot as never)
    }
    const props = createTestPetPageProps(view, {
      t: translate,
      usePetCollection: select => select({
        revision: 1,
        pets: [{ petId: 'avenlo-pet', name: view.profile.name, placement: view.placement }],
      }),
      useCollectionStatus: select => select('ready'),
      useSelectedPet: select => select({ petId: 'avenlo-pet', view }),
      useTheme: useDarkTheme,
    })
    render(<PetPage {...props} />)

    const deleteBtn = screen.getByRole('button', { name: `${zh.deletePet} ${view.profile.name}` }) as HTMLButtonElement
    expect(deleteBtn.disabled).toBe(true)
  })
})

describe('F-18: cold start prefetches only idle and lazy-loads remaining actions with deduplicated cache', () => {
  function createBridgeFixture(actionCount = 29) {
    const actions: PetActionMeta[] = [
      { name: 'idle', role: 'idle', pool: 'idle' },
      ...Array.from({ length: actionCount - 1 }, (_, index) => ({
        name: index === 0 ? 'wave' : index === 1 ? 'jump' : `action-${String(index)}`,
        role: 'action' as const,
        pool: 'category' as const,
      })),
    ]
    const first: PetView = {
      ...petFixture(),
      revision: 1,
      enabled: true,
      renderer: { generation: 2, ready: false },
      appearance: { id: 'dsh-pet-original', version: 'c253868-1', revision: 1, actions },
      pendingAppearance: null,
    }
    const listeners = new Set<(event: PetDesktopEvent) => void>()
    const queue: PetView[] = [first]
    let wake: (() => void) | undefined
    const emit = (event: PetDesktopEvent) => {
      for (const listener of [...listeners]) listener(event)
    }
    const push = (frame: PetView) => {
      queue.push(frame)
      wake?.()
      wake = undefined
    }

    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async (req) => {
        queueMicrotask(() => { emit({ type: 'ready', generation: req.generation }) })
        return { generation: req.generation }
      }),
      hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async (appearance) => {
        emit({
          type: 'prepared',
          generation: appearance.generation,
          requestId: appearance.requestId,
          appearanceRevision: appearance.appearanceRevision,
          ok: true,
        })
      }),
      activate: vi.fn<PetDesktopApi['activate']>(async (decision) => {
        queueMicrotask(() => {
          emit({
            type: 'activated',
            generation: decision.generation,
            requestId: decision.requestId,
            appearanceRevision: decision.appearanceRevision,
          })
        })
      }),
      discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
      command: vi.fn<PetDesktopApi['command']>(async () => {}),
      notice: vi.fn<PetDesktopApi['notice']>(async () => {}),
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }

    const assetDeferredByName = new Map<string, ReturnType<typeof deferred<PetAsset>>>()
    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        while (!signal.aborted) {
          const next = queue.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      },
      configure: vi.fn<PetBridgeRemote['configure']>(async () => first),
      importAppearance: vi.fn<PetBridgeRemote['importAppearance']>(async () => first),
      catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
        id: 'dsh-pet-original',
        version: 'c253868-1',
        revision: 1,
        actions,
        scheduler: { top: { idle: 68, turn: 5, move: 5 }, categories: {} },
      })),
      asset: vi.fn<PetBridgeRemote['asset']>(async (_id, _version, name) => {
        const custom = assetDeferredByName.get(name)
        if (custom !== undefined) return await custom.promise
        return {
          mime: 'video/webm' as const,
          dataBase64: btoa(name),
          digest: `digest-${name}`,
        }
      }),
      confirmAppearance: vi.fn<PetBridgeRemote['confirmAppearance']>(async () => first),
      rendererReady: vi.fn<PetBridgeRemote['rendererReady']>(async () => ({ ...first, renderer: { generation: 2, ready: true } })),
      rendererDetached: vi.fn<PetBridgeRemote['rendererDetached']>(async () => null),
      report: vi.fn<PetBridgeRemote['report']>(async () => 'ok' as const),
      play: vi.fn<PetBridgeRemote['play']>(async name => ({
        petId: petId('avenlo-pet'),
        sessionId: SessionId('s1'),
        playbackId: playbackId(`pb-${name}`),
        commandId: commandId(`cmd-${name}`),
        appearanceRevision: 1,
        rendererGeneration: 2,
        name,
        status: 'accepted' as const,
        createdAt: 1,
        updatedAt: 1,
        rendererTerminalReported: false,
      })),
      stop: vi.fn<PetBridgeRemote['stop']>(async () => null),
      sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    }

    const onError = vi.fn()
    const start = () => startPetDesktopBridge({
      remote,
      desktop,
      failureText: 'failed',
      actionFailedText: 'failed',
      sessionFailedText: 'failed',
      queryBalance: vi.fn(async () => null),
      startChat: vi.fn(async () => SessionId('s1')),
      newSession: vi.fn(async () => SessionId('s1')),
      onError,
    })

    return { first, desktop, remote, emit, push, start, onError, assetDeferredByName }
  }

  it('fetches at most 1 idle asset on 29-action cold start and lazy-loads + deduplicates later actions', async () => {
    const f = createBridgeFixture(29)
    const bridge = f.start()
    try {
      await flush(12)

      // Cold start: <= 2 assetPet requests (specifically 1 for 'idle'), NOT 29!
      expect(f.remote.asset).toHaveBeenCalledTimes(1)
      expect(vi.mocked(f.remote.asset).mock.calls.map(call => call[2])).toEqual(['idle'])
      expect(f.desktop.present).toHaveBeenCalledTimes(1)
      expect(vi.mocked(f.desktop.present).mock.calls[0]?.[0].assets.map(a => a.name)).toEqual(['idle'])
      expect(f.remote.rendererReady).toHaveBeenCalledTimes(1)
      expect(f.onError).not.toHaveBeenCalled()

      // 1st on-demand play of 'wave': lazy-loads 'wave', hydrates carrier, then dispatches play command.
      f.push({
        ...f.first,
        revision: 2,
        renderer: { generation: 2, ready: true },
        command: {
          petId: petId('avenlo-pet'),
          sessionId: SessionId('s1'),
          playbackId: playbackId('pb-wave-1'),
          commandId: commandId('cmd-wave-1'),
          appearanceRevision: 1,
          rendererGeneration: 2,
          name: 'wave',
          status: 'accepted',
          createdAt: 10,
          updatedAt: 10,
          rendererTerminalReported: false,
        },
      })
      await flush(12)

      expect(f.remote.asset).toHaveBeenCalledTimes(2)
      expect(vi.mocked(f.remote.asset).mock.calls.map(call => call[2])).toEqual(['idle', 'wave'])
      expect(f.desktop.present).toHaveBeenCalledTimes(2)
      expect(vi.mocked(f.desktop.present).mock.calls[1]?.[0].assets.map(a => a.name)).toEqual(['idle', 'wave'])
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'play', name: 'wave' }))

      // 2nd play of 'wave': cache hit -> 0 extra asset requests and 0 extra present calls!
      f.push({
        ...f.first,
        revision: 3,
        renderer: { generation: 2, ready: true },
        command: {
          petId: petId('avenlo-pet'),
          sessionId: SessionId('s1'),
          playbackId: playbackId('pb-wave-2'),
          commandId: commandId('cmd-wave-2'),
          appearanceRevision: 1,
          rendererGeneration: 2,
          name: 'wave',
          status: 'accepted',
          createdAt: 20,
          updatedAt: 20,
          rendererTerminalReported: false,
        },
      })
      await flush(12)

      expect(f.remote.asset).toHaveBeenCalledTimes(2)
      expect(f.desktop.present).toHaveBeenCalledTimes(2)

      // Concurrent triggers for uncached 'jump' (action-request + Host play while in-flight) deduplicate to 1 fetch.
      const jumpDeferred = deferred<PetAsset>()
      f.assetDeferredByName.set('jump', jumpDeferred)
      f.emit({ type: 'action-request', generation: 2, name: 'jump' })
      f.push({
        ...f.first,
        revision: 4,
        renderer: { generation: 2, ready: true },
        command: {
          petId: petId('avenlo-pet'),
          sessionId: SessionId('s1'),
          playbackId: playbackId('pb-jump-1'),
          commandId: commandId('cmd-jump-1'),
          appearanceRevision: 1,
          rendererGeneration: 2,
          name: 'jump',
          status: 'accepted',
          createdAt: 30,
          updatedAt: 30,
          rendererTerminalReported: false,
        },
      })
      await flush(12)

      expect(f.remote.asset).toHaveBeenCalledTimes(3)
      expect(vi.mocked(f.remote.asset).mock.calls.map(call => call[2])).toEqual(['idle', 'wave', 'jump'])

      jumpDeferred.resolve({ mime: 'video/webm', dataBase64: btoa('jump'), digest: 'digest-jump' })
      await flush(12)

      expect(f.remote.asset).toHaveBeenCalledTimes(3)
      expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'play', name: 'jump' }))
      expect(f.onError).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('keeps lazy pending prepare/activate entries alive across async macrotasks and retries after prepared ok:false', async () => {
    const f = createBridgeFixture(4)
    let wavePresentAttempt = 0
    vi.mocked(f.desktop.present).mockImplementation(async (appearance) => {
      if (appearance.requestId.startsWith('lazy:')) {
        wavePresentAttempt += 1
        const ok = wavePresentAttempt >= 2
        setTimeout(() => {
          f.emit({
            type: 'prepared',
            generation: appearance.generation,
            requestId: appearance.requestId,
            appearanceRevision: appearance.appearanceRevision,
            ok,
            ...(ok ? {} : { reason: 'decode-error' }),
          })
        }, 15)
        return
      }
      f.emit({
        type: 'prepared',
        generation: appearance.generation,
        requestId: appearance.requestId,
        appearanceRevision: appearance.appearanceRevision,
        ok: true,
      })
    })
    vi.mocked(f.desktop.activate).mockImplementation(async (decision) => {
      setTimeout(() => {
        f.emit({
          type: 'activated',
          generation: decision.generation,
          requestId: decision.requestId,
          appearanceRevision: decision.appearanceRevision,
        })
      }, 15)
    })

    const bridge = f.start()
    try {
      await vi.waitFor(() => {
        expect(f.remote.rendererReady).toHaveBeenCalledTimes(1)
      })

      // 1st attempt: async prepared(ok: false) -> must NOT dispatch play and must clear lazy.loaded so retry works.
      f.push({
        ...f.first,
        revision: 2,
        renderer: { generation: 2, ready: true },
        command: {
          petId: petId('avenlo-pet'),
          sessionId: SessionId('s1'),
          playbackId: playbackId('pb-wave-fail'),
          commandId: commandId('cmd-wave-fail'),
          appearanceRevision: 1,
          rendererGeneration: 2,
          name: 'wave',
          status: 'accepted',
          createdAt: 10,
          updatedAt: 10,
          rendererTerminalReported: false,
        },
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(wavePresentAttempt).toBe(1)
      expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'play', name: 'wave' }))

      // 2nd attempt: retries lazy hydration across async macrotasks -> activates and dispatches play.
      f.push({
        ...f.first,
        revision: 3,
        renderer: { generation: 2, ready: true },
        command: {
          petId: petId('avenlo-pet'),
          sessionId: SessionId('s1'),
          playbackId: playbackId('pb-wave-retry'),
          commandId: commandId('cmd-wave-retry'),
          appearanceRevision: 1,
          rendererGeneration: 2,
          name: 'wave',
          status: 'accepted',
          createdAt: 20,
          updatedAt: 20,
          rendererTerminalReported: false,
        },
      })
      await vi.waitFor(() => {
        expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'play', name: 'wave' }))
      })
      expect(wavePresentAttempt).toBe(2)
      expect(f.desktop.activate).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'lazy:1:2' }))
      expect(f.onError).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })

  it('includes appearanceRevision in asset cache key so revision updates re-fetch assets instead of reusing stale blobs', async () => {
    const f = createBridgeFixture(4)
    let fetchCount = 0
    vi.mocked(f.remote.asset).mockImplementation(async (_id, _version, name) => {
      fetchCount += 1
      return {
        mime: 'video/webm' as const,
        dataBase64: btoa(`${name}-rev-${String(fetchCount)}`),
        digest: `digest-${name}-fetch-${String(fetchCount)}`,
      }
    })
    const bridge = f.start()
    try {
      await flush(12)
      expect(f.remote.asset).toHaveBeenCalledTimes(1)
      expect(vi.mocked(f.desktop.present).mock.calls[0]?.[0].assets[0]?.digest).toBe('digest-idle-fetch-1')

      // Same appearance (id, version) with incremented appearanceRevision must NOT hit stale rev-1 cache.
      f.push({
        ...f.first,
        revision: 2,
        appearance: {
          ...f.first.appearance!,
          revision: 2,
        },
      })
      await flush(12)
      expect(f.remote.asset).toHaveBeenCalledTimes(2)
      expect(vi.mocked(f.desktop.present).mock.calls[1]?.[0].assets[0]?.digest).toBe('digest-idle-fetch-2')
      expect(f.onError).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })
})

describe('Pet-P1-6 & P1-7: web carrier disables desktop-only controls and removes appearance jargon', () => {
  it('disables desktop-only controls when isWebCarrier is true while keeping web controls editable', () => {
    const view = petFixture()
    const props = createTestPetPageProps(view, {
      desktopAvailable: true,
      isWebCarrier: true,
      t: translate,
    })
    render(<PetPage {...props} />)

    expect(screen.getByRole('checkbox', { name: zh.proactiveChatFeature })).toHaveProperty('disabled', false)
    expect(screen.getByRole('checkbox', { name: zh.proactiveVoiceEnabled })).toHaveProperty('disabled', false)
    expect(screen.getByRole('checkbox', { name: zh.whisperFeature })).toHaveProperty('disabled', false)
    expect(screen.getByRole('checkbox', { name: zh.voiceBroadcast })).toHaveProperty('disabled', false)
    expect(screen.getByRole('checkbox', { name: zh.clickSound })).toHaveProperty('disabled', false)

    expect(screen.getByRole('checkbox', { name: zh.lockScreen })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: zh.voiceHotkeyLabel })).toHaveProperty('disabled', true)
    expect(screen.getByRole('checkbox', { name: zh.desktopWatchEnabled })).toHaveProperty('disabled', true)
    expect(screen.getByRole('checkbox', { name: zh.edgePeekEnabled })).toHaveProperty('disabled', true)
    expect(screen.getByRole('checkbox', { name: zh.windowSupervisorEnabled })).toHaveProperty('disabled', true)
    expect(screen.getByRole('spinbutton', { name: zh.x })).toHaveProperty('disabled', true)
    expect(screen.getByRole('spinbutton', { name: zh.y })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: zh.savePlacement })).toHaveProperty('disabled', true)
  })

  it('uses plain appearance copy without Stage-1/Stage-2 jargon or raw built-in id subtitle', () => {
    expect(zh.quickImportStage2).toBe('导入自定义桌宠目录')
    expect(en.quickImportStage2).toBe('Import custom pet folder')
    expect(en.quickImportStage2Hint).not.toMatch(/Stage-[12]/iu)
    render(
      <ul>
        <PetCustomAppearanceRow
          entry={{ id: 'dsh-pet-original', version: 'c253868-1', bytes: 4096, used: true }}
          isConfirmingRemove={false}
          ready={true}
          desktopAvailable={true}
          hasPendingAppearance={false}
          t={translate}
          onUseEntry={vi.fn()}
          onStartRemove={vi.fn()}
          onConfirmRemove={vi.fn()}
          onCancelRemove={vi.fn()}
        />
      </ul>,
    )
    expect(screen.getByText(zh.builtin)).toBeTruthy()
    expect(screen.queryByText(/dsh-pet-original/)).toBeNull()
    expect(screen.getByText(zh.builtin).closest('[title]')?.getAttribute('title')).toBe('dsh-pet-original · c253868-1')
  })
})
