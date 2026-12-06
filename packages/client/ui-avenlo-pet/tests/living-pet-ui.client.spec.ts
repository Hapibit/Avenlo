// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PetDesktopApi, PetDesktopCommand, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetChatReplyView, PetView, PetWhisperView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'

const flush = async (): Promise<void> => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

function makeBaseView(): PetView {
  return {
    revision: 1,
    enabled: true,
    boundSessionId: null,
    profile: {
      name: '小鱼',
      sizePx: 256,
      sizePercent: 25,
      anchor: 'bottom-right',
      offsetX: 24,
      offsetY: 24,
      fixed: false,
      workEnabled: true,
      clickSound: true,
      notifications: false,
      lockScreen: false,
      tray: true,
      frequency: { idle: 60, turn: 10, move: 10, action: 20 },
      physics: {
        gravity: 1400,
        elasticity: 0.75,
        friction: 2.5,
        force: 1,
        topBounce: true,
        petCollision: true,
        collisionShake: true,
        tiltGravity: true,
        shakeThrow: true,
      },
    },
    appearance: {
      id: 'fish',
      version: '1',
      revision: 1,
      actions: [
        { name: 'idle', role: 'idle', pool: 'idle' },
        { name: '侧身急躁跑', role: 'action', pool: 'baifan' },
        { name: '吃饭·碗饭', role: 'action', pool: 'baifan' },
      ],
    },
    growth: { enabled: false, currentStageId: null, stages: [] },
    placement: { x: 100, y: 100, width: 256, height: 256 },
    renderer: { generation: 2, ready: true },
    command: null,
    work: { state: 'idle', task: null },
    pendingAppearance: null,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ui-avenlo-pet quick-chat echo, feeding warmth, bubble actions, and explain reactions', () => {
  it('echoes watchChatReplies without auto-yanking main window on send, focuses on open-session, and reacts warmly to feeding & explain events', async () => {
    const view = makeBaseView()
    const listeners = new Set<(event: PetDesktopEvent) => void>()
    const emit = (event: PetDesktopEvent): void => {
      for (const listener of [...listeners]) listener(event)
    }

    const notices: Parameters<PetDesktopApi['notice']>[0][] = []
    const commands: PetDesktopCommand[] = []

    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
      hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async (app) => {
        queueMicrotask(() => {
          emit({
            type: 'prepared',
            petId: 'alpha',
            ownerToken: 'owner-1',
            generation: app.generation,
            requestId: app.requestId,
            appearanceRevision: app.appearanceRevision,
            ok: true,
          })
        })
      }),
      activate: vi.fn<PetDesktopApi['activate']>(async (req) => {
        queueMicrotask(() => {
          emit({
            type: 'activated',
            petId: 'alpha',
            ownerToken: 'owner-1',
            generation: req.generation,
            requestId: req.requestId,
            appearanceRevision: req.appearanceRevision,
          })
          emit({ type: 'visibility-state', petId: 'alpha', ownerToken: 'owner-1', generation: req.generation, visible: true })
          emit({ type: 'sleep-state', petId: 'alpha', ownerToken: 'owner-1', generation: req.generation, sleeping: false })
        })
      }),
      discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
      command: vi.fn<PetDesktopApi['command']>(async (cmd) => { commands.push(cmd) }),
      notice: vi.fn<PetDesktopApi['notice']>(async (req) => { notices.push(req) }),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }),
    }

    let pushChatReply: ((reply: PetChatReplyView) => void) | undefined
    const recordFeeding = vi.fn(async () => true)
    const recordGesture = vi.fn(async () => true)
    const recordSleep = vi.fn(async () => true)
    const openSession = vi.fn()
    let silent = false

    const remote: PetBridgeRemote = {
      watch: async function* (signal) {
        yield view
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      },
      catalog: vi.fn(async () => ({
        id: 'fish',
        version: '1',
        revision: 1,
        actions: [
          { name: 'idle', role: 'idle' as const, pool: 'idle' as const },
          { name: '侧身急躁跑', role: 'action' as const, pool: 'baifan' as const },
          { name: '吃饭·碗饭', role: 'action' as const, pool: 'baifan' as const },
        ],
        scheduler: { top: { idle: 80, turn: 10, move: 10 }, categories: {} },
      })),
      asset: vi.fn(async () => ({ mime: 'video/webm' as const, dataBase64: btoa('clip'), digest: '0'.repeat(64) })),
      confirmAppearance: vi.fn(async () => view),
      rendererReady: vi.fn(async () => view),
      rendererDetached: vi.fn(async () => view),
      report: vi.fn(async () => 'ok' as const),
      play: vi.fn(async (name: string, rev: number) => ({
        playbackId: 'pb-feed-1' as never,
        petId: 'alpha' as never,
        sessionId: SessionId('s-main'),
        commandId: 'cmd-feed-1' as never,
        name,
        appearanceRevision: rev,
        rendererGeneration: 2,
        status: 'accepted' as const,
        createdAt: 1,
        updatedAt: 1,
        rendererTerminalReported: false,
      })),
      stop: vi.fn(async () => null),
      configure: vi.fn(async () => view),
      importAppearance: vi.fn(async () => view),
      sendInput: vi.fn(async (_sid: SessionId, _text: string, requestId: string) => ({ queued: true as const, requestId })),
      recordFeeding,
      recordGesture,
      recordSleep,
      watchWhisper: async function* (signal) {
        yield null as PetWhisperView | null
        await new Promise<void>((_, reject) => {
          signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      },
      requestWhisper: vi.fn(async (_sid: SessionId, requestId: string) => ({ queued: true as const, requestId })),
      cancelWhisper: vi.fn(async () => true),
      watchChatReplies: async function* (signal) {
        while (!signal.aborted) {
          const next = await new Promise<PetChatReplyView>((resolve, reject) => {
            pushChatReply = resolve
            signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
          })
          yield next
        }
      },
    }

    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      ownerToken: 'owner-1',
      remote,
      desktop,
      focusSessionOnQuickChat: false,
      isSilent: () => silent,
      failureText: '操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请选择会话',
      queryBalance: async () => null,
      startChat: async () => SessionId('s-main'),
      newSession: async () => SessionId('s-main'),
      currentSession: () => SessionId('s-main'),
      openSession,
      onError: vi.fn(),
    })

    await flush()
    emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner-1', generation: 2 })
    await flush()
    await flush()

    // 1. Desktop quick-chat send does NOT auto-yank openSession
    emit({
      type: 'input-request',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      text: '你好呀',
      requestId: 'q-1',
      attemptId: 'att-1',
    })
    await flush()
    expect(openSession).not.toHaveBeenCalled()

    // 2. watchChatReplies surfaces concise reply bubble with voice-reply, quick-chat, open-session chips
    pushChatReply?.({
      requestId: 'q-1',
      sessionId: 's-main',
      turn: 1,
      text: '我在呢，随时陪你一起看~',
      expiresAt: Date.now() + 15_000,
    })
    await flush()
    expect(notices).toContainEqual(expect.objectContaining({
      generation: 2,
      text: '我在呢，随时陪你一起看~',
      priority: 'interactive',
      sessionId: 's-main',
      actions: [
        { id: 'voice-reply', label: '语音回复', primary: true, sessionId: 's-main' },
        { id: 'quick-chat', label: '打字回', sessionId: 's-main' },
        { id: 'open-session', label: '打开对话', sessionId: 's-main' },
      ],
    }))

    // Clicking 'promote-session' focuses the target session without prefilling any draft into main composer
    const prefillSpy = vi.fn()
    window.addEventListener('avenlo-pet:prefill-composer', prefillSpy)
    emit({
      type: 'bubble-action',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      actionId: 'promote-session',
      sessionId: 's-main',
      draft: '接续桌边对话：不应预填',
    })
    await flush()
    window.removeEventListener('avenlo-pet:prefill-composer', prefillSpy)
    expect(openSession).toHaveBeenCalledWith('s-main')
    expect(prefillSpy).not.toHaveBeenCalled()

    // 3. Tactile petting gesture forwards to recordGesture
    emit({
      type: 'gesture',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      kind: 'petting',
      gestureId: 1,
    })
    await flush()
    expect(recordGesture).toHaveBeenCalledWith('s-main', 2, 1, 'petting', expect.any(AbortSignal))

    // 4. 'feed' bubble-action prefers '吃饭·碗饭' over '侧身急躁跑' and shows warm '吃饱啦，元气恢复中~' on ended receipt
    emit({
      type: 'bubble-action',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      actionId: 'feed',
    })
    await flush()
    expect(remote.play).toHaveBeenCalledWith('吃饭·碗饭', 1, expect.any(AbortSignal))
    emit({
      type: 'receipt',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      report: {
        playbackId: 'pb-feed-1' as never,
        petId: 'alpha' as never,
        sessionId: SessionId('s-main'),
        commandId: 'cmd-feed-1' as never,
        appearanceRevision: 1,
        rendererGeneration: 2,
        status: 'ended',
      },
    })
    await flush()
    expect(recordFeeding).toHaveBeenCalledTimes(1)
    expect(notices).toContainEqual(expect.objectContaining({
      generation: 2,
      text: '吃饱啦，元气恢复中~',
    }))

    // 5. Explain reaction ('confused' -> '聊两句' quick-chat chip + draft; 'aha' -> '打开对话' chip + draft; blocked when silent)
    expect(bridge.notifyExplainReaction?.({
      kind: 'confused',
      topic: '事件循环与微任务',
      detail: 'Promise.then 何时执行',
      sessionId: 's-main',
      callId: 'exp-1',
    })).toBe(true)
    expect(notices).toContainEqual(expect.objectContaining({
      text: '「事件循环与微任务」（Promise.then 何时执行）有点绕？慢下来，我们一起拆开看~',
      priority: 'interactive',
      actionHint: 'comfort',
      reaction: 'confused',
      actions: [
        {
          id: 'quick-chat',
          label: '聊两句',
          primary: true,
          draft: '关于「事件循环与微任务」（Promise.then 何时执行），能再帮我拆解一下吗？',
        },
        { id: 'dismiss', label: '继续' },
      ],
    }))

    const confusedNotice = notices.find(item => item.reaction === 'confused')
    expect(confusedNotice).toBeDefined()
    const openCallsBeforeQuickChat = openSession.mock.calls.length
    const quickChatPrefills: unknown[] = []
    const onQuickChatPrefill = (ev: Event): void => {
      quickChatPrefills.push((ev as CustomEvent<unknown>).detail)
    }
    window.addEventListener('avenlo-pet:prefill-composer', onQuickChatPrefill)
    emit({
      type: 'bubble-action',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      actionId: 'quick-chat',
      ...(confusedNotice?.noticeId === undefined ? {} : { noticeId: confusedNotice.noticeId }),
      sessionId: 's-main',
      draft: '关于「事件循环与微任务」（Promise.then 何时执行），能再帮我拆解一下吗？',
    })
    await flush()
    window.removeEventListener('avenlo-pet:prefill-composer', onQuickChatPrefill)
    expect(quickChatPrefills).toEqual([])
    expect(openSession).toHaveBeenCalledTimes(openCallsBeforeQuickChat)

    expect(bridge.notifyExplainReaction?.({
      kind: 'aha',
      topic: '闭包作用域',
      sessionId: 's-main',
      callId: 'exp-2',
    })).toBe(true)
    expect(notices).toContainEqual(expect.objectContaining({
      text: '太棒啦，「闭包作用域」一下子通透了！',
      priority: 'interactive',
      actionHint: 'celebrate',
      reaction: 'aha',
    }))

    silent = true
    expect(bridge.notifyExplainReaction?.({
      kind: 'explored',
      topic: '虚拟DOM',
      sessionId: 's-main',
      callId: 'exp-3',
    })).toBe(false)

    // 6. 'sleep' bubble-action sends soft-sleep command AND calls recordSleep so companion sleepiness recovers
    silent = false
    emit({
      type: 'bubble-action',
      petId: 'alpha',
      ownerToken: 'owner-1',
      generation: 2,
      actionId: 'sleep',
    })
    await flush()
    expect(commands).toContainEqual(expect.objectContaining({ kind: 'soft-sleep', sleeping: true }))
    expect(recordSleep).toHaveBeenCalledWith('s-main', 2, 1, true, expect.any(AbortSignal))

    await bridge.dispose()
    await bridge.done
  })

  it('subscribes to window avenlo-explain:reaction CustomEvent in mountPetUi and cleans up on dispose', async () => {
    const view = makeBaseView()
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } } as never)
    ctx.provide('sessions', {
      list: {
        getSnapshot: () => ({
          byId: {
            's-exp': { id: SessionId('s-exp'), updatedAt: 100, retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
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

    const listeners = new Set<(ev: PetDesktopEvent) => void>()
    const emit = (ev: PetDesktopEvent): void => { for (const fn of [...listeners]) fn(ev) }
    let ownerToken: string | null = null
    const notices: Parameters<PetDesktopApi['notice']>[0][] = []
    const desktop: PetDesktopApi = {
      currentOwner: () => ownerToken,
      claimOwner: vi.fn<NonNullable<PetDesktopApi['claimOwner']>>(async () => {
        ownerToken = 'owner-exp'
        return { ownerToken }
      }),
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
      hide: vi.fn<PetDesktopApi['hide']>(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async (app) => {
        queueMicrotask(() => {
          emit({
            type: 'prepared',
            petId: 'avenlo-pet',
            ...(ownerToken !== null ? { ownerToken } : {}),
            generation: app.generation,
            requestId: app.requestId,
            appearanceRevision: app.appearanceRevision,
            ok: true,
          })
        })
      }),
      activate: vi.fn<PetDesktopApi['activate']>(async (req) => {
        queueMicrotask(() => {
          emit({
            type: 'activated',
            petId: 'avenlo-pet',
            ...(ownerToken !== null ? { ownerToken } : {}),
            generation: req.generation,
            requestId: req.requestId,
            appearanceRevision: req.appearanceRevision,
          })
          emit({
            type: 'visibility-state',
            petId: 'avenlo-pet',
            ...(ownerToken !== null ? { ownerToken } : {}),
            generation: req.generation,
            visible: true,
          })
          emit({
            type: 'sleep-state',
            petId: 'avenlo-pet',
            ...(ownerToken !== null ? { ownerToken } : {}),
            generation: req.generation,
            sleeping: false,
          })
        })
      }),
      discard: vi.fn<PetDesktopApi['discard']>(async () => {}),
      command: vi.fn<PetDesktopApi['command']>(async () => {}),
      notice: vi.fn<PetDesktopApi['notice']>(async (req) => { notices.push(req) }),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((fn) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }),
    }

    const parked = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
    ctx.provide('remote.avenloPet', {
      watch: vi.fn((sig: AbortSignal) => (async function* () { yield view; await parked(sig) })()),
      watchPets: vi.fn((sig: AbortSignal) => (async function* () {
        yield {
          revision: 1,
          pets: [{
            petId: 'avenlo-pet',
            revision: 1,
            name: '小鱼',
            enabled: true,
            appearance: { id: 'fish', version: '1', revision: 1 },
            placement: view.placement,
            growth: { enabled: false, currentStageId: null },
          }],
        }
        await parked(sig)
      })()),
      watchPet: vi.fn((_id: string, sig: AbortSignal) => (async function* () { yield view; await parked(sig) })()),
      catalogPet: vi.fn(async () => ({
        ok: true as const,
        value: {
          id: 'fish',
          version: '1',
          revision: 1,
          actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })),
      assetPet: vi.fn(async () => ({
        ok: true as const,
        value: { mime: 'video/webm', dataBase64: btoa('idle'), digest: '0'.repeat(64) },
      })),
      confirmPetAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
      rendererPetReady: vi.fn(async () => ({ ok: true as const, value: view })),
      rendererPetDetached: vi.fn(async () => ({ ok: true as const, value: view })),
      reportPet: vi.fn(async () => ({ ok: true as const, value: 'ok' })),
      configurePet: vi.fn(async () => ({ ok: true as const, value: view })),
      importPetAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
      playPet: vi.fn(),
      stopPet: vi.fn(),
      listTodos: vi.fn(async () => ({ ok: true as const, value: [] })),
      addTodo: vi.fn(),
      updateTodo: vi.fn(),
      removeTodo: vi.fn(),
      sendInput: vi.fn(async (_s: string, _t: string, requestId: string) => ({ ok: true as const, value: { queued: true, requestId } })),
      queryBalance: vi.fn(async () => ({ ok: true as const, value: { ok: false, provider: 'mock', reason: 'unsupported' } })),
    } as never)

    try {
      const fiber = ctx.plugin({ inject: [...inject], apply: child => mountPetUi(child, [], desktop) })
      await fiber
      for (let i = 0; i < 30; i++) await Promise.resolve()
      emit({ type: 'ready', petId: 'avenlo-pet', ...(ownerToken !== null ? { ownerToken } : {}), generation: 2 })
      for (let i = 0; i < 30; i++) await Promise.resolve()

      const prefilledEvents: { sessionId?: string; text?: string }[] = []
      const onPrefill = (ev: Event): void => {
        prefilledEvents.push((ev as CustomEvent<{ sessionId?: string; text?: string }>).detail)
      }
      window.addEventListener('avenlo-pet:prefill-composer', onPrefill)

      window.dispatchEvent(new CustomEvent('avenlo-explain:reaction', {
        detail: {
          sessionId: 's-exp',
          callId: 'call-aha-1',
          kind: 'aha',
          topic: '二分查找不变量',
          title: '右开区间',
          detail: 'low <= high 改 low < high',
          timestamp: Date.now(),
        },
      }))

      const ahaNotice = notices.find(item => item.reaction === 'aha')
      expect(ahaNotice).toMatchObject({
        text: 'Nice! “二分查找不变量 · 右开区间” just clicked!',
        priority: 'interactive',
        reaction: 'aha',
        actions: [
          {
            id: 'open-session',
            label: 'Open chat',
            primary: true,
            sessionId: 's-exp',
            draft: 'Just clicked on “二分查找不变量 · 右开区间” (low <= high 改 low < high)—let’s keep exploring~',
          },
          { id: 'dismiss', label: 'Continue' },
        ],
      })

      emit({
        type: 'bubble-action',
        petId: 'avenlo-pet',
        ...(ownerToken !== null ? { ownerToken } : {}),
        generation: 2,
        actionId: 'open-session',
        ...(ahaNotice?.noticeId === undefined ? {} : { noticeId: ahaNotice.noticeId }),
        sessionId: 's-exp',
      })
      await flush()
      expect(prefilledEvents).toEqual([{
        sessionId: 's-exp',
        text: 'Just clicked on “二分查找不变量 · 右开区间” (low <= high 改 low < high)—let’s keep exploring~',
      }])
      window.removeEventListener('avenlo-pet:prefill-composer', onPrefill)

      await fiber.dispose()
      const countBefore = notices.length
      window.dispatchEvent(new CustomEvent('avenlo-explain:reaction', {
        detail: {
          sessionId: 's-exp',
          callId: 'call-aha-2',
          kind: 'explored',
          topic: '红黑树旋转',
        },
      }))
      expect(notices).toHaveLength(countBefore)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
