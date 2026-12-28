import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import type {
  PetActionMeta, PetAsset, PetCommandId, PetId, PetView, PlaybackId, PlaybackRecord,
} from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { startPetDesktopBridge, type PetBridgeRemote } from '../src/client/desktop-bridge.ts'
import { petFixture } from './fixture.client.ts'

async function flush(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function buildActions(names: readonly string[]): PetActionMeta[] {
  return [
    { name: 'idle', role: 'idle', pool: 'idle' },
    ...names.map(name => ({ name, role: 'action' as const, pool: 'category' as const, category: 'demo' })),
  ]
}

function createLazyBridgeFixture(actions: PetActionMeta[], revision = 1, id = 'fish', version = '1') {
  const first = petFixture()
  first.enabled = true
  first.renderer.ready = true
  first.pendingAppearance = null
  first.appearance = { id, version, revision, actions }
  const queue: PetView[] = [first]
  let wake: (() => void) | undefined
  let listener: ((event: PetDesktopEvent) => void) | undefined
  const presentedRequestIds: string[] = []
  let activeCatalogActions = actions
  let activeCatalogId = id
  let activeCatalogVersion = version
  let activeCatalogRevision = revision

  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => {
      listener?.({ type: 'ready', generation })
      listener?.({ type: 'sleep-state', generation, sleeping: false })
      listener?.({ type: 'visibility-state', generation, visible: true })
      return { generation }
    }),
    hide: vi.fn(async () => {}),
    present: vi.fn<PetDesktopApi['present']>(async (appearance) => {
      presentedRequestIds.push(appearance.requestId)
    }),
    command: vi.fn(async () => {}),
    activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => {
      listener = handler
      return () => { listener = undefined }
    }),
  }

  const watch = async function* (signal: AbortSignal) {
    const abort = () => wake?.()
    signal.addEventListener('abort', abort)
    try {
      while (!signal.aborted) {
        const frame = queue.shift()
        if (frame !== undefined) yield frame
        else await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  const assetCounts = new Map<string, number>()
  const makeAsset = (name: string, payload = `video-${name}`): PetAsset => ({
    mime: 'video/webm',
    dataBase64: payload,
    digest: `digest-${name}`,
  })
  const assetImpl = vi.fn<PetBridgeRemote['asset']>(async (reqId, reqVersion, name) => {
    const key = `${reqId}\0${reqVersion}\0${name}`
    assetCounts.set(key, (assetCounts.get(key) ?? 0) + 1)
    return makeAsset(name)
  })

  const remote: PetBridgeRemote = {
    watch,
    asset: assetImpl,
    catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({
      id: activeCatalogId,
      version: activeCatalogVersion,
      revision: activeCatalogRevision,
      actions: activeCatalogActions,
      scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} },
    })),
    configure: vi.fn(async () => first),
    importAppearance: vi.fn(async () => first),
    play: vi.fn<PetBridgeRemote['play']>(async (name, appearanceRevision): Promise<PlaybackRecord> => ({
      petId: 'avenlo-pet' as PetId,
      sessionId: 'root-session' as SessionId,
      playbackId: 'pb-cache-test' as PlaybackId,
      commandId: 'cmd-cache-test' as PetCommandId,
      name,
      appearanceRevision,
      rendererGeneration: first.renderer.generation,
      status: 'accepted',
      createdAt: 0,
      updatedAt: 0,
      rendererTerminalReported: false,
    })),
    stop: vi.fn(async () => null),
    confirmAppearance: vi.fn(async () => first),
    rendererReady: vi.fn(async () => first),
    rendererDetached: vi.fn(async () => first),
    report: vi.fn(async () => 'ok' as const),
    sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_sessionId, _text, requestId) => ({ queued: true, requestId })),
  }

  const onError = vi.fn()
  const bridge = startPetDesktopBridge({
    remote,
    desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: vi.fn(async () => 'root-session' as SessionId),
    newSession: vi.fn(async () => 'root-session' as SessionId),
    onError,
  })

  const emit = (event: PetDesktopEvent) => listener?.(event)
  const activateInitial = async (rev = revision) => {
    await flush()
    emit({ type: 'prepared', generation: 2, requestId: `resume:${String(rev)}`, appearanceRevision: rev, ok: true })
    await flush()
    emit({ type: 'activated', generation: 2, requestId: `resume:${String(rev)}`, appearanceRevision: rev })
    await flush()
  }

  const loadAndFailLazy = async (name: string, rev = activeCatalogRevision) => {
    const beforeCount = presentedRequestIds.length
    emit({ type: 'action-request', generation: 2, name })
    await flush(30)
    const reqId = presentedRequestIds[beforeCount]
    if (reqId !== undefined) {
      emit({ type: 'prepared', generation: 2, requestId: reqId, appearanceRevision: rev, ok: false, reason: 'probe' })
      await flush(30)
    }
  }

  const countFor = (name: string, reqId = id, reqVersion = version) =>
    assetCounts.get(`${reqId}\0${reqVersion}\0${name}`) ?? 0

  const pushFrame = (frame: PetView, nextCatalog?: { id: string; version: string; revision: number; actions: PetActionMeta[] }) => {
    if (nextCatalog !== undefined) {
      activeCatalogId = nextCatalog.id
      activeCatalogVersion = nextCatalog.version
      activeCatalogRevision = nextCatalog.revision
      activeCatalogActions = nextCatalog.actions
    }
    queue.push(frame)
    wake?.()
  }

  return {
    first,
    desktop,
    remote,
    assetImpl,
    bridge,
    onError,
    emit,
    activateInitial,
    loadAndFailLazy,
    countFor,
    pushFrame,
    presentedRequestIds,
  }
}

describe('desktop-bridge bounded LRU assetCache', () => {
  it('evicts the least-recently-used entry once cached entries exceed 64 and refreshes LRU on hit', async () => {
    const names = Array.from({ length: 65 }, (_, i) => `clip-${String(i + 1)}`)
    const f = createLazyBridgeFixture(buildActions(names))
    try {
      await f.activateInitial()
      // idle (1) + clip-1..clip-63 (63) = 64 cached entries.
      for (const name of names.slice(0, 63)) {
        await f.loadAndFailLazy(name)
      }
      expect(f.countFor('clip-1')).toBe(1)
      expect(f.countFor('clip-2')).toBe(1)

      // Hit clip-1 to promote it above clip-2 in LRU order (cache hit: no remote.asset call).
      await f.loadAndFailLazy('clip-1')
      expect(f.countFor('clip-1')).toBe(1)

      // Loading clip-64 (65th) evicts idle (oldest), and clip-65 (66th) evicts clip-2 (not clip-1!).
      await f.loadAndFailLazy('clip-64')
      await f.loadAndFailLazy('clip-65')

      // clip-1 must still be cached (still 1 fetch).
      await f.loadAndFailLazy('clip-1')
      expect(f.countFor('clip-1')).toBe(1)

      // clip-2 must have been evicted (re-fetched -> 2 fetches).
      await f.loadAndFailLazy('clip-2')
      expect(f.countFor('clip-2')).toBe(2)
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('evicts settled entries when estimated dataBase64.length * 2 bytes exceed 48 MiB', async () => {
    const payload20MiB = 'A'.repeat(10 * 1024 * 1024)
    const names = ['big-1', 'big-2', 'big-3']
    const f = createLazyBridgeFixture(buildActions(names))
    const baseAssetImpl: PetBridgeRemote['asset'] = async (reqId, reqVersion, name) => ({
      mime: 'video/webm',
      dataBase64: name === 'idle' ? 'idle' : payload20MiB,
      digest: `digest-${reqId}-${reqVersion}-${name}`,
    })
    const counts = new Map<string, number>()
    f.assetImpl.mockImplementation(async (reqId, reqVersion, name, signal) => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      return baseAssetImpl(reqId, reqVersion, name, signal)
    })

    try {
      await f.activateInitial()
      await f.loadAndFailLazy('big-1') // 20 MiB
      await f.loadAndFailLazy('big-2') // 40 MiB
      expect(counts.get('big-1')).toBe(1)
      expect(counts.get('big-2')).toBe(1)

      // Touch big-1 so big-2 becomes the LRU victim when big-3 pushes total > 48 MiB.
      await f.loadAndFailLazy('big-1')
      expect(counts.get('big-1')).toBe(1)

      await f.loadAndFailLazy('big-3') // 60 MiB -> evicts idle + big-2 -> 40 MiB

      await f.loadAndFailLazy('big-1')
      expect(counts.get('big-1')).toBe(1)

      await f.loadAndFailLazy('big-2')
      expect(counts.get('big-2')).toBe(2)
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('does not retain a single asset larger than 48 MiB', async () => {
    const payload50MiB = 'B'.repeat(25 * 1024 * 1024)
    const f = createLazyBridgeFixture(buildActions(['huge']))
    const counts = new Map<string, number>()
    f.assetImpl.mockImplementation(async (_reqId, _reqVersion, name) => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      return {
        mime: 'video/webm',
        dataBase64: name === 'idle' ? 'idle' : payload50MiB,
        digest: `digest-${name}`,
      }
    })
    try {
      await f.activateInitial()
      await f.loadAndFailLazy('huge')
      await f.loadAndFailLazy('huge')
      expect(counts.get('huge')).toBe(2)
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('evicts cached assets on revision switch, cancelProjection (disable/closed), and dispose()', async () => {
    const actions = buildActions(['wave'])
    const f = createLazyBridgeFixture(actions, 1, 'fish', '1')
    try {
      await f.activateInitial(1)
      await f.loadAndFailLazy('wave', 1)
      expect(f.countFor('idle', 'fish', '1')).toBe(1)
      expect(f.countFor('wave', 'fish', '1')).toBe(1)

      // Disable triggers cancelProjection() -> clears cache.
      f.pushFrame({ ...f.first, revision: 2, enabled: false, appearance: null, pendingAppearance: null })
      await flush(30)

      // Re-enable same (id, version, revision=1): idle must be re-fetched.
      f.pushFrame({ ...f.first, revision: 3, enabled: true, appearance: { id: 'fish', version: '1', revision: 1, actions }, pendingAppearance: null })
      await f.activateInitial(1)
      expect(f.countFor('idle', 'fish', '1')).toBe(2)

      // Switch to revision=2: assets fetched fresh for rev 2.
      f.pushFrame(
        { ...f.first, revision: 4, enabled: true, appearance: { id: 'fish', version: '1', revision: 2, actions }, pendingAppearance: null },
        { id: 'fish', version: '1', revision: 2, actions },
      )
      await f.activateInitial(2)
      expect(f.countFor('idle', 'fish', '1')).toBe(3)

      // Close triggers cancelProjection() -> clears cache.
      f.emit({ type: 'closed', generation: 2 })
      await flush(30)
      f.pushFrame(
        { ...f.first, revision: 5, enabled: true, renderer: { ...f.first.renderer, generation: 3 }, appearance: { id: 'fish', version: '1', revision: 2, actions }, pendingAppearance: null },
      )
      await flush(30)
      expect(f.countFor('idle', 'fish', '1')).toBe(4)

      await f.bridge.dispose()
      await f.bridge.done
      expect(f.onError).not.toHaveBeenCalled()
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('keeps in-flight asset requests deduplicated and safe when cache churn or dispose occurs', async () => {
    const names = ['slow', ...Array.from({ length: 65 }, (_, i) => `fast-${String(i + 1)}`)]
    const f = createLazyBridgeFixture(buildActions(names))
    const slowDeferred = deferred<PetAsset>()
    let slowCalls = 0
    f.assetImpl.mockImplementation(async (_reqId, _reqVersion, name) => {
      if (name === 'slow') {
        slowCalls += 1
        return await slowDeferred.promise
      }
      return { mime: 'video/webm', dataBase64: `vid-${name}`, digest: `digest-${name}` }
    })

    try {
      await f.activateInitial()
      // Fire two overlapping action-requests for 'slow'.
      f.emit({ type: 'action-request', generation: 2, name: 'slow' })
      f.emit({ type: 'action-request', generation: 2, name: 'slow' })
      await flush(20)
      expect(slowCalls).toBe(1)

      // Trigger dispose while 'slow' is still in flight; late settlement must not throw or trigger onError.
      await f.bridge.dispose()
      await f.bridge.done
      slowDeferred.resolve({ mime: 'video/webm', dataBase64: 'late-slow', digest: 'digest-slow' })
      await flush(20)
      expect(f.onError).not.toHaveBeenCalled()
    } finally {
      slowDeferred.resolve({ mime: 'video/webm', dataBase64: 'late-slow', digest: 'digest-slow' })
      await f.bridge.dispose()
      await f.bridge.done
    }
  })

  it('preserves the atomic full IPC appearance packet with 114 actions despite the 64-entry cache cap', async () => {
    const actions: PetActionMeta[] = Array.from({ length: 114 }, (_, index) => ({
      name: `action-${String(index)}`,
      role: index === 0 ? 'idle' as const : 'action' as const,
      pool: index === 0 ? 'idle' as const : 'category' as const,
      ...(index === 0 ? {} : { category: 'demo' }),
    }))
    const f = createLazyBridgeFixture(actions, 1, 'fish', '1')
    f.desktop.preview = vi.fn(async () => {})
    f.first.pendingAppearance = { requestId: 'candidate-114', id: 'fish', version: '1', revision: 1, actions }
    f.first.appearance = null
    try {
      await flush(80)
      for (let i = 0; i < 40; i += 1) await flush(20)
      expect(f.desktop.present).toHaveBeenCalledOnce()
      const presented = vi.mocked(f.desktop.present).mock.calls[0]?.[0]
      expect(presented?.assets).toHaveLength(114)
      expect(presented?.catalog.actions).toHaveLength(114)
    } finally {
      await f.bridge.dispose()
      await f.bridge.done
    }
  })
})
