import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type { PetOrganizeBatchResult, PetOrganizedEntry, PetView, PetWhisperView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { inject, mountPetUi } from '../src/client/mount.ts'
import { petFixture } from './fixture.client.ts'

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}

function makeEntry(overrides?: Partial<PetOrganizedEntry>): PetOrganizedEntry {
  return {
    entryId: 'org-entry-1',
    petId: 'avenlo-pet',
    sourcePath: 'C:\\Users\\demo\\Desktop\\报销单.pdf',
    targetPath: 'C:\\Users\\demo\\Documents\\Avenlo大肥鱼仓库\\财务票据\\报销单.pdf',
    fileName: '报销单.pdf',
    category: '财务票据',
    reason: '检测到发票与报销关键词',
    status: 'moved',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function bridgeHarness(
  remoteOverrides?: Partial<PetBridgeRemote>,
  options?: { readonly currentSession?: () => SessionId | undefined },
) {
  const first = petFixture()
  first.enabled = true
  first.renderer = { generation: 2, ready: true }
  first.appearance = { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
  let listener: ((event: PetDesktopEvent) => void) | undefined
  const notices: Array<Parameters<PetDesktopApi['notice']>[0]> = []
  const commands: Array<Parameters<PetDesktopApi['command']>[0]> = []
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation, petId, ownerToken }) => {
      const identity = {
        generation,
        ...(petId === undefined ? {} : { petId }),
        ...(ownerToken === undefined ? {} : { ownerToken }),
      }
      listener?.({ type: 'ready', ...identity })
      listener?.({ type: 'sleep-state', ...identity, sleeping: false })
      listener?.({ type: 'visibility-state', ...identity, visible: true })
      return { generation }
    }),
    hide: vi.fn(async () => {}),
    present: vi.fn<PetDesktopApi['present']>(async ({ generation, appearanceRevision, requestId, petId, ownerToken }) => {
      listener?.({
        type: 'prepared',
        generation,
        requestId,
        appearanceRevision,
        ok: true,
        ...(petId === undefined ? {} : { petId }),
        ...(ownerToken === undefined ? {} : { ownerToken }),
      })
    }),
    activate: vi.fn<PetDesktopApi['activate']>(async ({ generation, appearanceRevision, requestId, petId, ownerToken }) => {
      listener?.({
        type: 'activated',
        generation,
        requestId,
        appearanceRevision,
        ...(petId === undefined ? {} : { petId }),
        ...(ownerToken === undefined ? {} : { ownerToken }),
      })
    }),
    discard: vi.fn(async () => {}),
    command: vi.fn<PetDesktopApi['command']>(async (cmd) => { commands.push(cmd) }),
    notice: vi.fn<PetDesktopApi['notice']>(async (req) => { notices.push(req) }),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
      listener = handler
      return () => { listener = undefined }
    }),
  }

  let pushWhisper: ((value: PetWhisperView | null) => void) | undefined
  const watchWhisper = vi.fn((signal: AbortSignal) => (async function* () {
    const queue: Array<PetWhisperView | null> = []
    let wake: (() => void) | undefined
    pushWhisper = (value) => {
      queue.push(value)
      wake?.()
      wake = undefined
    }
    const onAbort = () => { wake?.() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted) {
        if (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined) yield next
        } else {
          await new Promise<void>((resolve) => { wake = resolve })
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  })())

  const watch = async function* (signal: AbortSignal) {
    yield first
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
  }

  const remote: PetBridgeRemote = {
    watch,
    asset: vi.fn(async () => ({ name: 'idle', mime: 'video/webm' as const, digest: 'a'.repeat(64), dataBase64: 'd2VibQ==' })),
    catalog: vi.fn(async () => ({
      id: 'fish',
      version: '1',
      revision: 1,
      actions: [{ name: 'idle', role: 'idle' as const, pool: 'idle' as const }],
      scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
    })),
    configure: vi.fn(async () => first),
    importAppearance: vi.fn(async () => first),
    play: vi.fn(),
    stop: vi.fn(async () => null),
    confirmAppearance: vi.fn(async () => first),
    rendererReady: vi.fn(async () => first),
    rendererDetached: vi.fn(async () => first),
    report: vi.fn(async () => 'ok' as const),
    sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_s, _t, requestId) => ({ queued: true as const, requestId })),
    watchWhisper,
    requestWhisper: vi.fn<NonNullable<PetBridgeRemote['requestWhisper']>>(async (_s, requestId) => ({ queued: true as const, requestId })),
    cancelWhisper: vi.fn(async () => true),
    ...remoteOverrides,
  }

  const startChat = vi.fn(async () => 'sess-chat' as SessionId)
  const newSession = vi.fn(async () => 'sess-new' as SessionId)
  const onError = vi.fn()
  const bridge = startPetDesktopBridge({
    petId: 'avenlo-pet',
    ownerToken: 'owner-1',
    remote,
    desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '请先选择对话',
    queryBalance: vi.fn(async () => null),
    startChat,
    newSession,
    currentSession: options?.currentSession ?? (() => undefined),
    onError,
  })

  return {
    first,
    desktop,
    remote,
    notices,
    commands,
    startChat,
    newSession,
    onError,
    bridge,
    emit: (event: PetDesktopEvent) => { listener?.({ ...event, petId: 'avenlo-pet', ownerToken: 'owner-1' }) },
    pushWhisper: (value: PetWhisperView | null) => { pushWhisper?.(value) },
  }
}

describe('desktop bridge organizer, speech forwarding, and interaction sync', () => {
  it('handles drop-files mode=organize with zero newSession calls, green/dark capsules, and empty/blocked/partial outcomes', async () => {
    const entry = makeEntry()
    let resolveBatch: ((value: PetOrganizeBatchResult) => void) | undefined
    const organizeFiles = vi.fn(async (): Promise<PetOrganizeBatchResult> => await new Promise((resolve) => {
      resolveBatch = resolve
    }))
    const f = bridgeHarness({ organizeFiles })
    try {
      await flush()

      // 1. Success flow: never calls newSession/startChat, emits green capsule immediately, then dark capsule with 3 chips
      f.emit({
        type: 'drop-files',
        generation: 2,
        paths: ['C:\\Users\\demo\\Desktop\\报销单.pdf'],
        mode: 'organize',
      })
      await flush()
      expect(f.newSession).not.toHaveBeenCalled()
      expect(f.startChat).not.toHaveBeenCalled()
      expect(organizeFiles).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', paths: ['C:\\Users\\demo\\Desktop\\报销单.pdf'] },
        expect.any(AbortSignal),
      )
      expect(f.notices.some(n => n.capsule?.tone === 'green' && n.capsule.label === '整理中')).toBe(true)

      resolveBatch?.({
        ok: true,
        entries: [entry],
        failed: [],
        primaryEntry: entry,
        primaryCategory: '财务票据',
        reason: '检测到发票与报销关键词',
      })
      await flush()

      const summary = f.notices.at(-1)
      expect(summary?.capsule).toEqual({ tone: 'dark', label: '财务票据' })
      expect(summary?.text).toContain('检测到发票与报销关键词')
      expect(summary?.actions).toEqual([
        { id: 'open-organized', label: '打开', primary: true, draft: 'org-entry-1' },
        { id: 'refile-organized', label: '改放位置', draft: 'org-entry-1' },
        { id: 'undo-organized', label: '撤销', draft: 'org-entry-1' },
      ])

      // 2. Empty paths -> clear message, no organizeFiles or newSession call
      const callsBeforeEmpty = organizeFiles.mock.calls.length
      f.emit({ type: 'drop-files', generation: 2, paths: [], mode: 'organize' })
      await flush()
      expect(organizeFiles).toHaveBeenCalledTimes(callsBeforeEmpty)
      expect(f.newSession).not.toHaveBeenCalled()
      expect(f.notices.at(-1)?.text).toContain('拖入本地文件')

      // 3. Blocked / all-failed batch -> dark unfiled notice without action chips
      organizeFiles.mockResolvedValueOnce({
        ok: false,
        entries: [],
        failed: [{ path: 'C:\\Users\\demo\\.env', reason: '安全策略拦截敏感凭据、密钥或系统/临时文件' }],
      })
      f.emit({ type: 'drop-files', generation: 2, paths: ['C:\\Users\\demo\\.env'], mode: 'organize' })
      await flush()
      const blockedNotice = f.notices.at(-1)
      expect(blockedNotice?.capsule).toEqual({ tone: 'dark', label: '未归档' })
      expect(blockedNotice?.text).toContain('安全策略拦截')
      expect(blockedNotice?.actions).toBeUndefined()

      // 4. Partial failure -> dark summary notice includes both success category and partial failure note
      organizeFiles.mockResolvedValueOnce({
        ok: true,
        entries: [entry],
        failed: [{ path: 'C:\\missing.txt', reason: '文件不存在或无法读取' }],
        primaryEntry: entry,
        primaryCategory: '财务票据',
        reason: '发票归档',
      })
      f.emit({
        type: 'drop-files',
        generation: 2,
        paths: ['C:\\Users\\demo\\Desktop\\报销单.pdf', 'C:\\missing.txt'],
        mode: 'organize',
      })
      await flush()
      const partialNotice = f.notices.at(-1)
      expect(partialNotice?.capsule).toEqual({ tone: 'dark', label: '财务票据' })
      expect(partialNotice?.text).toContain('发票归档')
      expect(partialNotice?.text).toContain('1 个未整理')
      expect(f.newSession).not.toHaveBeenCalled()
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('handles organize-file, open-organized, refile-organized, and undo-organized bubble-actions', async () => {
    const entry = makeEntry()
    const refiled = makeEntry({
      category: '工作项目',
      targetPath: 'C:\\Users\\demo\\Documents\\Avenlo大肥鱼仓库\\工作项目\\报销单.pdf',
      status: 'refiled',
    })
    const organizeFiles = vi.fn(async (): Promise<PetOrganizeBatchResult> => ({
      ok: true,
      entries: [entry],
      failed: [],
      primaryEntry: entry,
      primaryCategory: '财务票据',
      reason: '发票票据',
    }))
    const openOrganizedEntry = vi.fn(async () => ({ ok: true, entry }))
    const refileOrganizedEntry = vi.fn(async () => ({ ok: true, entry: refiled }))
    const undoOrganizedEntry = vi.fn(async () => ({ ok: true, entry: makeEntry({ status: 'undone' }) }))
    const listOrganizeCategories = vi.fn(async () => ['工作项目', '文档', '临时文件', '财务票据'])

    const f = bridgeHarness({
      organizeFiles,
      openOrganizedEntry,
      refileOrganizedEntry,
      undoOrganizedEntry,
      listOrganizeCategories,
    })
    try {
      await flush()

      // 1. organize-file
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'organize-file', draft: 'C:\\Desktop\\报销单.pdf' })
      await flush()
      expect(organizeFiles).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', paths: ['C:\\Desktop\\报销单.pdf'] },
        expect.any(AbortSignal),
      )
      expect(f.notices.some(n => n.capsule?.tone === 'green' && n.capsule.label === '整理中')).toBe(true)
      expect(f.notices.at(-1)?.capsule).toEqual({ tone: 'dark', label: '财务票据' })

      // 2. open-organized
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'open-organized', draft: 'org-entry-1' })
      await flush()
      expect(openOrganizedEntry).toHaveBeenCalledWith({ entryId: 'org-entry-1' }, expect.any(AbortSignal))

      // 3. refile-organized without category offers quick category chips
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'refile-organized', draft: 'org-entry-1' })
      await flush()
      expect(listOrganizeCategories).toHaveBeenCalledTimes(1)
      expect(f.notices.at(-1)?.actions).toEqual([
        { id: 'refile-organized', label: '工作项目', primary: true, draft: 'org-entry-1|工作项目' },
        { id: 'refile-organized', label: '文档', draft: 'org-entry-1|文档' },
        { id: 'refile-organized', label: '临时文件', draft: 'org-entry-1|临时文件' },
      ])

      // 4. refile-organized with "entryId|category" refiles and updates dark notice
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'refile-organized', draft: 'org-entry-1|工作项目' })
      await flush()
      expect(refileOrganizedEntry).toHaveBeenCalledWith(
        { petId: 'avenlo-pet', entryId: 'org-entry-1', category: '工作项目' },
        expect.any(AbortSignal),
      )
      const refiledNotice = f.notices.at(-1)
      expect(refiledNotice?.capsule).toEqual({ tone: 'dark', label: '工作项目' })
      expect(refiledNotice?.text).toContain('工作项目')

      // 5. undo-organized
      f.emit({ type: 'bubble-action', generation: 2, actionId: 'undo-organized', draft: 'org-entry-1' })
      await flush()
      expect(undoOrganizedEntry).toHaveBeenCalledWith({ entryId: 'org-entry-1' }, expect.any(AbortSignal))
      expect(f.notices.at(-1)?.text).toContain('已放回原位置')
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('forwards whisper imageName, capsule, and walkTarget walk-to command for silent notices and whispers', async () => {
    const f = bridgeHarness(undefined, { currentSession: () => 'sess-new' as SessionId })
    try {
      await flush()
      f.pushWhisper({
        petId: 'avenlo-pet' as never,
        sessionId: 'sess-1' as SessionId,
        requestId: 'watch-1',
        generation: 2,
        text: '桌面上新落了一张票据，我帮你收好呀？',
        expiresAt: Date.now() + 20_000,
        silentNotice: true,
        noticeId: 'desktop-watch-1',
        imageName: 'Ciallo',
        capsule: { tone: 'green', label: '新文件' },
        walkTarget: { x: 420, y: 180 },
        actions: [{ id: 'organize-file', label: '帮我归档', primary: true, draft: 'C:\\Desktop\\ticket.pdf' }],
      })
      await flush()

      const silentNotice = f.notices.find(n => n.noticeId === 'desktop-watch-1')
      expect(silentNotice?.imageName).toBe('Ciallo')
      expect(silentNotice?.capsule).toEqual({ tone: 'green', label: '新文件' })
      expect(f.commands).toContainEqual(expect.objectContaining({
        kind: 'walk-to',
        generation: 2,
        x: 420,
        y: 180,
        returnAfterMs: 6000,
      }))

      // Also verify regular whisper result forwarding
      f.emit({ type: 'whisper-request', generation: 2, requestId: 'req-w-1' })
      await flush()
      f.pushWhisper({
        petId: 'avenlo-pet' as never,
        sessionId: 'sess-new' as SessionId,
        requestId: 'req-w-1',
        generation: 2,
        text: '贴贴屏幕边看你写代码~',
        expiresAt: Date.now() + 20_000,
        imageName: '吃白饭的大肥鱼',
        capsule: { tone: 'dark', label: '日常' },
        walkTarget: { x: 160, y: 90 },
      })
      await flush()

      const whisperNotice = f.notices.find(n => n.whisper?.requestId === 'req-w-1')
      expect(whisperNotice?.imageName).toBe('吃白饭的大肥鱼')
      expect(whisperNotice?.capsule).toEqual({ tone: 'dark', label: '日常' })
      expect(f.commands).toContainEqual(expect.objectContaining({
        kind: 'walk-to',
        generation: 2,
        x: 160,
        y: 90,
        returnAfterMs: 6000,
      }))
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('wires organizer RPCs and syncs edge-peek and window-supervisor on startup and setProactiveSettings updates in mountPetUi', async () => {
    const ctx = new Context()
    class Remote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount = vi.fn(async () => () => {})
    }
    new Remote()
    ctx.provide('connection', { generation: { getSnapshot: () => ({ id: 'g1' }), subscribe: () => () => {} } } as never)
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

    const view: PetView = {
      ...petFixture(),
      enabled: true,
      appearance: { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] },
      renderer: { generation: 2, ready: true },
    }
    const entry = makeEntry()
    const organizeFiles = vi.fn(async () => ({
      ok: true as const,
      value: { ok: true, entries: [entry], failed: [], primaryEntry: entry, primaryCategory: '财务票据', reason: '票据' },
    }))
    const openOrganizedEntry = vi.fn(async () => ({ ok: true as const, value: { ok: true, entry } }))
    const refileOrganizedEntry = vi.fn(async () => ({ ok: true as const, value: { ok: true, entry } }))
    const undoOrganizedEntry = vi.fn(async () => ({ ok: true as const, value: { ok: true, entry } }))
    const listOrganizeCategories = vi.fn(async () => ({ ok: true as const, value: ['财务票据', '工作项目'] }))
    const getProactiveSettings = vi.fn(async () => ({
      ok: true as const,
      value: {
        enabled: true,
        vibePreset: 'normal-buddy',
        ambientSightEnabled: false,
        voiceEnabled: true,
        voiceHotkey: 'Alt+Space',
        desktopWatchEnabled: false,
        warehouseDir: '',
        edgePeekEnabled: false,
        windowSupervisorEnabled: true,
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 0,
        dailyMaxTokens: 0,
      },
    }))
    const setProactiveSettings = vi.fn(async (req: Record<string, unknown>) => ({
      ok: true as const,
      value: {
        ok: true,
        enabled: true,
        vibePreset: 'normal-buddy',
        ambientSightEnabled: false,
        voiceEnabled: true,
        voiceHotkey: 'Alt+Space',
        desktopWatchEnabled: Boolean(req.desktopWatchEnabled),
        warehouseDir: typeof req.warehouseDir === 'string' ? req.warehouseDir : '',
        edgePeekEnabled: req.edgePeekEnabled !== false,
        windowSupervisorEnabled: req.windowSupervisorEnabled === true,
        dailyTurnsUsed: 0,
        dailyTokensUsed: 0,
        dailyMaxTurns: 0,
        dailyMaxTokens: 0,
      },
    }))

    const owner = {
      watch: (signal: AbortSignal) => (async function* () {
        yield view
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      })(),
      catalog: vi.fn(async () => ({
        ok: true as const,
        value: {
          id: 'fish',
          version: '1',
          revision: 1,
          actions: [{ name: 'idle', role: 'idle', pool: 'idle' }],
          scheduler: { top: { idle: 100, turn: 0, move: 0 }, categories: {} },
        },
      })),
      asset: vi.fn(async () => ({
        ok: true as const,
        value: { name: 'idle', mime: 'video/webm', digest: 'a'.repeat(64), dataBase64: 'd2VibQ==' },
      })),
      configure: vi.fn(async () => ({ ok: true as const, value: view })),
      importAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
      play: vi.fn(),
      stop: vi.fn(async () => ({ ok: true as const, value: null })),
      confirmAppearance: vi.fn(async () => ({ ok: true as const, value: view })),
      rendererReady: vi.fn(async () => ({ ok: true as const, value: view })),
      rendererDetached: vi.fn(async () => ({ ok: true as const, value: view })),
      report: vi.fn(async () => ({ ok: true as const, value: 'ok' })),
      sendInput: vi.fn(async (_s: string, _t: string, requestId: string) => ({ ok: true as const, value: { queued: true, requestId } })),
      getProactiveSettings,
      setProactiveSettings,
      organizeFiles,
      openOrganizedEntry,
      refileOrganizedEntry,
      undoOrganizedEntry,
      listOrganizeCategories,
    }
    ctx.provide('remote:avenloPet', owner as never)

    let listener: ((event: PetDesktopEvent) => void) | undefined
    const commands: Array<Parameters<PetDesktopApi['command']>[0]> = []
    const desktop: PetDesktopApi = {
      open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
        listener?.({ type: 'ready', generation })
        listener?.({ type: 'sleep-state', generation, sleeping: false })
        listener?.({ type: 'visibility-state', generation, visible: true })
        return { generation }
      }),
      hide: vi.fn(async () => {}),
      present: vi.fn<PetDesktopApi['present']>(async ({ generation, appearanceRevision, requestId }) => {
        listener?.({ type: 'prepared', generation, requestId, appearanceRevision, ok: true })
      }),
      activate: vi.fn<PetDesktopApi['activate']>(async ({ generation, appearanceRevision, requestId }) => {
        listener?.({ type: 'activated', generation, requestId, appearanceRevision })
      }),
      discard: vi.fn(async () => {}),
      command: vi.fn<PetDesktopApi['command']>(async (cmd) => { commands.push(cmd) }),
      notice: vi.fn(async () => {}),
      subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
        listener = handler
        return () => { listener = undefined }
      }),
    }

    try {
      await ctx.plugin({
        inject: [...inject],
        apply: child => mountPetUi(child, [], desktop),
      })

      await vi.waitFor(() => {
        expect(getProactiveSettings).toHaveBeenCalled()
        expect(commands).toContainEqual(expect.objectContaining({ kind: 'edge-peek', generation: 2, enabled: false }))
        expect(commands).toContainEqual(expect.objectContaining({ kind: 'window-supervisor', generation: 2, enabled: true }))
      })

      // Update settings via injected PetPage setProactiveSettings -> syncs edge-peek & window-supervisor commands
      const slotEntry = ctx.slots.entriesOfSlot('settings.section').find(item => item.options.id === 'avenlo-pet')
      const injected = slotEntry?.inject?.() as {
        setProactiveSettings?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
      } | undefined
      expect(injected?.setProactiveSettings).toBeTypeOf('function')
      await injected?.setProactiveSettings?.({
        desktopWatchEnabled: true,
        warehouseDir: 'D:\\Warehouse',
        edgePeekEnabled: true,
        windowSupervisorEnabled: false,
      }, new AbortController().signal)

      expect(setProactiveSettings).toHaveBeenCalledWith({
        desktopWatchEnabled: true,
        warehouseDir: 'D:\\Warehouse',
        edgePeekEnabled: true,
        windowSupervisorEnabled: false,
      }, expect.any(AbortSignal))
      await vi.waitFor(() => {
        expect(commands).toContainEqual(expect.objectContaining({ kind: 'edge-peek', generation: 2, enabled: true }))
        expect(commands).toContainEqual(expect.objectContaining({ kind: 'window-supervisor', generation: 2, enabled: false }))
      })

      // Organizer drop & actions route through wired owner RPCs
      listener?.({ type: 'drop-files', generation: 2, paths: ['C:\\Desktop\\报销单.pdf'], mode: 'organize' })
      await vi.waitFor(() => {
        expect(organizeFiles).toHaveBeenCalledWith(
          { petId: 'avenlo-pet', paths: ['C:\\Desktop\\报销单.pdf'] },
          expect.any(AbortSignal),
        )
      })
      listener?.({ type: 'bubble-action', generation: 2, actionId: 'open-organized', draft: 'org-entry-1' })
      await vi.waitFor(() => {
        expect(openOrganizedEntry).toHaveBeenCalledWith({ entryId: 'org-entry-1' }, expect.any(AbortSignal))
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('routes ask-file bubble-action to openSession when focusSessionOnQuickChat is enabled', async () => {
    const openSession = vi.fn()
    const f = bridgeHarness(undefined, { currentSession: () => 'sess-active' as SessionId })
    const desktop2 = f.desktop
    await f.bridge.dispose()
    await f.bridge.done

    let listener: ((event: PetDesktopEvent) => void) | undefined
    const bridge = startPetDesktopBridge({
      petId: 'avenlo-pet',
      ownerToken: 'owner-1',
      remote: f.remote,
      desktop: {
        ...desktop2,
        subscribe: (handler) => { listener = handler; return () => { listener = undefined } },
      },
      failureText: '桌宠操作失败',
      actionFailedText: '动作未执行',
      sessionFailedText: '请先选择对话',
      focusSessionOnQuickChat: true,
      queryBalance: vi.fn(async () => null),
      startChat: f.startChat,
      newSession: f.newSession,
      openSession,
      currentSession: () => 'sess-active' as SessionId,
      onError: f.onError,
    })
    try {
      await flush()
      listener?.({
        type: 'bubble-action',
        generation: 2,
        actionId: 'ask-file',
        sessionId: 'sess-active',
        draft: '帮我看看桌面上刚落下的合同.pdf',
        petId: 'avenlo-pet',
        ownerToken: 'owner-1',
      })
      await flush()
      expect(openSession).toHaveBeenCalledWith('sess-active')
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  })
})
