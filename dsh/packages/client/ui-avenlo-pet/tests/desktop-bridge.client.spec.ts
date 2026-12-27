import type { PetDesktopApi, PetDesktopEvent } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, vi } from 'vitest'
import * as bridgeModule from '../src/client/desktop-bridge.ts'
import { startPetDesktopBridge, type PetBridgeRemote, type PetVoiceControl, type PetVoiceCoordinator } from '../src/client/desktop-bridge.ts'
import { sanitizeNoticeText } from '../src/client/desktop-bridge-types.ts'
import { petFixture } from './fixture.client.ts'
import type { PetActionMeta, PetAsset, PetPlaybackReceipt, PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((answer, fail) => { resolve = answer; reject = fail })
  return { promise, resolve, reject }
}
function fixture() {
  const first = petFixture(); first.enabled = true
  first.pendingAppearance = { requestId: 'candidate', id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' }] }
  const queue: PetView[] = [first]
  let wake: (() => void) | undefined
  const asset = deferred<PetAsset>()
  let listener: ((event: PetDesktopEvent) => void) | undefined
  const unsubscribe = vi.fn()
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation, petId, ownerToken }) => {
      const identity = { generation, ...(petId === undefined ? {} : { petId }), ...(ownerToken === undefined ? {} : { ownerToken }) }
      listener?.({ type: 'ready', ...identity })
      listener?.({ type: 'sleep-state', ...identity, sleeping: false })
      listener?.({ type: 'visibility-state', ...identity, visible: true })
      return { generation }
    }),
    hide: vi.fn(async () => {}), present: vi.fn(async () => {}), command: vi.fn(async () => {}),
    activate: vi.fn(async () => {}), discard: vi.fn(async () => {}),
    notice: vi.fn(async () => {}),
    subscribe: vi.fn<PetDesktopApi['subscribe']>((handler) => { listener = handler; return unsubscribe }),
  }
  const watch = async function* (signal: AbortSignal) {
    const abort = () => wake?.()
    signal.addEventListener('abort', abort)
    try {
      while (!signal.aborted) {
        const frame = queue.shift()
        if (frame) yield frame
        else await new Promise<void>((resolve) => { wake = resolve })
      }
    }
    finally { signal.removeEventListener('abort', abort) }
  }
  const remote: PetBridgeRemote = {
    watch, asset: vi.fn(async () => await asset.promise), catalog: vi.fn<PetBridgeRemote['catalog']>(async () => ({ id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle', pool: 'idle' }], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } })),
    configure: vi.fn(async () => first),
    importAppearance: vi.fn(async () => first), play: vi.fn(), stop: vi.fn(async () => null),
    confirmAppearance: vi.fn(async () => ({ ...first, pendingAppearance: null, appearance: first.pendingAppearance })),
    rendererReady: vi.fn(async () => first), rendererDetached: vi.fn(async () => first), report: vi.fn(async () => 'ok' as const),
    sendInput: vi.fn<PetBridgeRemote['sendInput']>(async (_session, _text, requestId) => ({ queued: true as const, requestId })),
  }
  const onError = vi.fn()
  const startChat = vi.fn(async () => 'new-session' as never)
  const newSession = vi.fn(async () => 'call-session' as never)
  const openSession = vi.fn()
  const callListeners = new Set<(state: { phase: string; outputLevel?: number; error?: string; muted?: boolean }) => void>()
  let callState: { phase: string; outputLevel?: number; error?: string; muted?: boolean } = { phase: 'idle' }
  const callSession = {
    callOwner: 'chat' as 'chat' | 'skydive' | 'pet' | undefined,
    petCallId: undefined as string | undefined,
    get snapshot() { return callState },
    subscribe: vi.fn((listener: (state: typeof callState) => void) => {
      callListeners.add(listener); listener(callState)
      return () => { callListeners.delete(listener) }
    }),
    start: vi.fn(async (intent?: { pet?: true; petId?: string }) => {
      callSession.callOwner = intent?.pet ? 'pet' : 'chat'
      callSession.petCallId = intent?.pet ? intent.petId : undefined
      setCallState({ phase: 'connecting' })
      setCallState({ phase: 'listening' })
    }),
    stop: vi.fn(async () => {
      callSession.callOwner = 'chat'
      callSession.petCallId = undefined
      setCallState({ phase: 'idle' })
    }),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
  }
  const setCallState = (next: typeof callState): void => {
    callState = next
    for (const listener of callListeners) listener(callState)
  }
  let stopState: 'clear' | 'pending' | 'unknown' = 'clear'
  let stopTarget: { stop(): Promise<void> } | undefined
  let stopPending: Promise<void> | undefined
  const stopFence = {
    get state() { return stopState },
    stop(target: { stop(): Promise<void> }): Promise<void> {
      stopTarget = target
      if (stopPending !== undefined) return stopPending
      stopState = 'pending'
      const pending = target.stop().then(() => { stopState = 'clear'; stopPending = undefined }, (error: unknown) => {
        stopState = 'unknown'; stopPending = undefined; throw error
      })
      stopPending = pending
      return pending
    },
    retry(): Promise<void> {
      if (stopPending !== undefined) return stopPending
      if (stopTarget === undefined) return Promise.reject(new Error('stop target unavailable'))
      return this.stop(stopTarget)
    },
  }
  const voice = { sessionOf: vi.fn(() => callSession), stopFence }
  return { first, asset, desktop, remote, onError, unsubscribe, startChat, newSession, openSession, callSession, setCallState, voice,
    emit: (event: PetDesktopEvent) => listener?.(event),
    push: (frame: PetView) => { queue.push(frame); wake?.() },
    start: (queryBalance: (signal: AbortSignal) => Promise<string | null> = vi.fn(async () => null)) => startPetDesktopBridge({ remote, desktop, failureText: '桌宠操作失败', actionFailedText: '动作未执行', sessionFailedText: '无法打开新会话', queryBalance, startChat, newSession, openSession, voice: () => voice, onError }),
  }
}

it('cancels superseded balance queries and ignores their late results', async () => {
  const f = fixture(), first = deferred<string | null>(), second = deferred<string | null>()
  const signals: AbortSignal[] = []
  const query = vi.fn((signal: AbortSignal) => { signals.push(signal); return signals.length === 1 ? first.promise : second.promise })
  const bridge = f.start(query); await flush()
  f.emit({ type: 'balance-request', generation: 2 }); await flush()
  f.emit({ type: 'balance-request', generation: 2 }); await flush()
  expect(signals[0]?.aborted).toBe(true)
  second.resolve('新余额'); await flush()
  first.resolve('旧余额'); await flush()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ text: '新余额' }))
  expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '旧余额' }))
  await bridge.dispose(); await bridge.done
})

it.each(['closed', 'dispose'] as const)('cancels balance on %s and ignores a late response', async (action) => {
  const f = fixture(), response = deferred<string | null>()
  let signal: AbortSignal | undefined
  const bridge = f.start((value) => { signal = value; return response.promise }); await flush()
  f.emit({ type: 'balance-request', generation: 2 }); await flush()
  if (action === 'closed') { f.emit({ type: 'closed', generation: 2 }); await flush() }
  else await bridge.dispose()
  expect(signal?.aborted).toBe(true)
  response.resolve('迟到余额'); await flush()
  expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '迟到余额' }))
  await bridge.dispose(); await bridge.done
})

async function activateCommitted(f: ReturnType<typeof fixture>) {
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
  f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
  return bridge
}

it('delivers a committed idle preview before fetching the remaining clips without declaring readiness', async () => {
  const f = fixture()
  const actions = [
    { name: 'wave', role: 'action', pool: 'category' }, { name: 'idle', role: 'idle', pool: 'idle' },
  ] satisfies PetActionMeta[]
  f.first.appearance = { id: 'fish', version: '1', revision: 1, actions }
  f.first.pendingAppearance = null
  vi.mocked(f.remote.catalog).mockResolvedValue({ id: 'fish', version: '1', revision: 1, actions,
    scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } })
  const idle = { mime: 'video/webm', dataBase64: 'aWRsZQ==', digest: 'idle-digest' } as const
  vi.mocked(f.remote.asset).mockImplementation(async (_id, _version, name) => name === 'idle' ? idle : await f.asset.promise)
  const preview = vi.fn(async (_appearance: Parameters<typeof f.desktop.present>[0]) => {})
  f.desktop.preview = preview
  const bridge = f.start()
  try {
    await flush()
    expect(preview).toHaveBeenCalledOnce()
    expect(preview.mock.calls[0]?.[0]).toMatchObject({
      generation: 2,
      requestId: 'resume:1',
      assets: [{ ...idle, name: 'idle', role: 'idle' }],
      catalog: { actions: [actions[1]] },
    })
    expect(preview.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.remote.asset).mock.invocationCallOrder[1]!)
    expect(f.desktop.present).not.toHaveBeenCalled()
    expect(f.remote.rendererReady).not.toHaveBeenCalled()

    f.asset.resolve({ mime: 'video/webm', dataBase64: 'd2F2ZQ==', digest: 'wave-digest' }); await flush()
    expect(f.desktop.present).toHaveBeenCalledOnce()
    expect(vi.mocked(f.desktop.present).mock.calls[0]?.[0]).toMatchObject({
      assets: [{ name: 'wave' }, { name: 'idle' }],
      catalog: { actions },
    })
    expect(vi.mocked(f.remote.asset).mock.calls.map(call => call[2])).toEqual(['idle', 'wave'])
    expect(f.remote.rendererReady).not.toHaveBeenCalled()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    expect(f.remote.rendererReady).not.toHaveBeenCalled()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    expect(f.remote.rendererReady).toHaveBeenCalledOnce()
  } finally { await bridge.dispose(); await bridge.done }
})

it('projects only completed explicit sleep gestures belonging to the currently selected root', async () => {
  const f = fixture()
  const recordSleep = vi.fn<NonNullable<PetBridgeRemote['recordSleep']>>(async () => true)
  f.remote.recordSleep = recordSleep
  const first = SessionId('first-root'), second = SessionId('second-root')
  let selected = first
  let sessionChanged: (() => void) | undefined
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  const bridge = startPetDesktopBridge({
    ...f, failureText: 'failed', actionFailedText: 'failed', sessionFailedText: 'failed', voice: () => f.voice,
    queryBalance: vi.fn(async () => null), currentSession: () => selected,
    watchSession: (notify) => { sessionChanged = notify; return () => { sessionChanged = undefined } },
  })
  try {
    await flush()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: true })
    await flush()
    expect(recordSleep).not.toHaveBeenCalled()

    clock.mockReturnValue(110)
    f.emit({ type: 'sleep-state', generation: 2, sleeping: true, interactionId: 1, interactionStartedAt: 105 })
    await flush()
    expect(recordSleep).toHaveBeenCalledExactlyOnceWith(first, 2, 1, true, expect.any(AbortSignal))

    clock.mockReturnValue(120)
    selected = second
    sessionChanged?.()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false, interactionId: 2, interactionStartedAt: 115 })
    await flush()
    expect(recordSleep).toHaveBeenCalledTimes(1)

    clock.mockReturnValue(130)
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false, interactionId: 3, interactionStartedAt: 125 })
    await flush()
    expect(recordSleep).toHaveBeenLastCalledWith(second, 2, 3, false, expect.any(AbortSignal))
  } finally {
    clock.mockRestore()
    await bridge.dispose(); await bridge.done
  }
})

it('waits for an accepted ended rice clip even when its receipt arrives before the play response', async () => {
  const f = fixture()
  const recordFeeding = vi.fn<NonNullable<PetBridgeRemote['recordFeeding']>>(async () => true)
  const pendingPlay = deferred<Awaited<ReturnType<PetBridgeRemote['play']>>>()
  f.remote.recordFeeding = recordFeeding
  const session = SessionId('selected-root')
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  vi.mocked(f.remote.catalog).mockResolvedValue({ id: 'fish', version: '1', revision: 1, actions: [
    { name: 'idle', role: 'idle', pool: 'idle' }, { name: 'meal', role: 'action', pool: 'baifan' },
  ], scheduler: { top: { idle: 10, turn: 5, move: 5 }, categories: {} } })
  vi.mocked(f.remote.play).mockReturnValue(pendingPlay.promise)
  const bridge = startPetDesktopBridge({
    ...f, failureText: 'failed', actionFailedText: 'failed', sessionFailedText: 'failed', voice: () => f.voice,
    queryBalance: vi.fn(async () => null), currentSession: () => session,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    const report = { petId: 'avenlo-pet', sessionId: session, playbackId: 'rice-play', commandId: 'rice-command',
      appearanceRevision: 1, rendererGeneration: 2, status: 'playing' } as PetPlaybackReceipt

    f.emit({ type: 'action-request', generation: 2, name: 'meal' }); await flush()
    expect(f.remote.play).toHaveBeenCalledWith('meal', 1, expect.any(AbortSignal))
    f.emit({ type: 'receipt', generation: 2, report }); await flush()
    expect(recordFeeding).not.toHaveBeenCalled()
    f.emit({ type: 'receipt', generation: 2, report: { ...report, status: 'ended' } }); await flush()
    expect(recordFeeding).not.toHaveBeenCalled()
    pendingPlay.resolve({ ...report, name: 'meal', status: 'accepted', createdAt: 10, updatedAt: 10, rendererTerminalReported: false })
    await flush()
    expect(recordFeeding).toHaveBeenCalledExactlyOnceWith(session, 2, report.playbackId, expect.any(AbortSignal))
  } finally { await bridge.dispose(); await bridge.done }
})

it('forwards the saved home corner and offsets, including later changes, to the same renderer', async () => {
  const f = fixture()
  const bridge = await activateCommitted(f)
  expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'behavior',
    home: { anchor: f.first.profile.anchor, offsetX: f.first.profile.offsetX, offsetY: f.first.profile.offsetY } }))
  const changed = { ...f.first, revision: f.first.revision + 1,
    profile: { ...f.first.profile, anchor: 'top-left' as const, offsetX: 35, offsetY: 66 } }
  f.push(changed); await flush()
  expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ kind: 'behavior',
    home: { anchor: 'top-left', offsetX: 35, offsetY: 66 } }))
  await bridge.dispose(); await bridge.done
})

it('uses configured size instead of oversized saved window geometry without guessing a repair', async () => {
  const f = fixture()
  f.first.profile.sizePx = 462
  f.first.placement = { x: -900, y: 40, width: 1800, height: 1800 }
  const bridge = f.start(); await flush()
  expect(f.desktop.open).toHaveBeenCalledWith({ generation: 2,
    bounds: { x: -900, y: 40, width: 462, height: 462 }, visible: true, sizePercent: 20, displayHint: f.first.placement })
  expect(f.remote.configure).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('delegates percentage limiting to the native target screen and retains the configured size after a capped receipt', async () => {
  vi.stubGlobal('window', { screen: { availWidth: 600, availHeight: 720 } })
  try {
    const f = fixture(); f.first.profile.sizePx = 462
    const bridge = await activateCommitted(f)
    expect(f.desktop.open).toHaveBeenCalledWith({ generation: 2,
      bounds: { ...f.first.placement, width: 462, height: 462 }, visible: true, sizePercent: 20, displayHint: f.first.placement })
    const capped = { ...f.first.placement, x: -900, y: 40, width: 320, height: 320 }
    vi.mocked(f.remote.configure).mockResolvedValue({ ...f.first, revision: 4, placement: capped })
    f.emit({ type: 'placement', generation: 2, bounds: capped }); await flush()
    expect(f.remote.configure).toHaveBeenCalledWith({ placement: capped }, 3, expect.any(AbortSignal))
    const calls = vi.mocked(f.desktop.open).mock.calls.length
    f.push({ ...f.first, revision: 4, placement: capped }); await flush()
    expect(f.desktop.open).toHaveBeenCalledTimes(calls)
    f.push({ ...f.first, revision: 5, placement: capped, profile: { ...f.first.profile, sizePercent: 100 } }); await flush()
    expect(f.desktop.open).toHaveBeenLastCalledWith({ generation: 2,
      bounds: { ...capped, width: 462, height: 462 }, visible: true, sizePercent: 100 })
    await bridge.dispose(); await bridge.done
  } finally { vi.unstubAllGlobals() }
})

it('reopens when the configured width changes even while the last actual placement remains capped', async () => {
  const f = fixture(), bridge = await activateCommitted(f)
  const frame = { ...f.first, revision: 4, profile: { ...f.first.profile, sizePx: 800 } }
  f.push(frame); await flush()
  expect(f.desktop.open).toHaveBeenLastCalledWith({ generation: 2,
    bounds: { ...f.first.placement, width: 800, height: 800 }, visible: true, sizePercent: 20 })
  const count = vi.mocked(f.desktop.open).mock.calls.length
  f.push({ ...frame, revision: 5, profile: { ...frame.profile, name: '仅改名字' } }); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(count)
  f.push({ ...frame, revision: 6, profile: { ...frame.profile, anchor: 'top-left', offsetX: 12 } }); await flush()
  expect(f.desktop.open).toHaveBeenLastCalledWith({ generation: 2,
    bounds: { ...f.first.placement, width: 800, height: 800 }, visible: true, sizePercent: 20,
    home: { anchor: 'top-left', offsetX: 12, offsetY: 100 } })
  const placed = { x: -1268, y: 100, width: 683, height: 683 }
  const finalProfile = { ...frame.profile, anchor: 'top-left' as const, offsetX: 12 }
  vi.mocked(f.remote.configure).mockResolvedValue({ ...frame, revision: 7, profile: finalProfile, placement: placed })
  f.emit({ type: 'placement', generation: 2, bounds: placed }); await flush()
  const finalCount = vi.mocked(f.desktop.open).mock.calls.length
  f.push({ ...frame, revision: 7, profile: finalProfile, placement: placed }); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(finalCount)
  expect(f.remote.configure).toHaveBeenLastCalledWith({ placement: placed }, 6, expect.any(AbortSignal))
  await bridge.dispose(); await bridge.done
})
it('applies a saved placement to an activated native window in the same generation', async () => {
  const f = fixture(), bridge = await activateCommitted(f)
  const placement = { x: 80, y: 90, width: 320, height: 320 }
  f.push({ ...f.first, revision: 4, placement }); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(2)
  expect(f.desktop.open).toHaveBeenLastCalledWith({ generation: 2, bounds: placement, visible: true, sizePercent: 20 })
  expect(f.desktop.present).toHaveBeenCalledTimes(1)
  await bridge.dispose(); await bridge.done
})

it('does not persist a placement echo or reopen for its owner-frame echo', async () => {
  const f = fixture(), bridge = await activateCommitted(f)
  const placement = { x: 80, y: 90, width: 320, height: 320 }
  f.push({ ...f.first, revision: 4, placement }); await flush()
  f.emit({ type: 'placement', generation: 2, bounds: placement }); await flush()
  f.push({ ...f.first, revision: 5, placement: { ...placement } }); await flush()
  expect(f.remote.configure).not.toHaveBeenCalled()
  expect(f.desktop.open).toHaveBeenCalledTimes(2)
  await bridge.dispose(); await bridge.done
})

it('persists a native move without reopening the same geometry when the owner echoes it', async () => {
  const f = fixture(), bridge = await activateCommitted(f)
  const placement = { ...f.first.placement, x: 120, y: 130 }
  vi.mocked(f.remote.configure).mockResolvedValue({ ...f.first, revision: 4, placement })
  f.emit({ type: 'placement', generation: 2, bounds: placement }); await flush()
  expect(f.remote.configure).toHaveBeenCalledOnce()
  f.push({ ...f.first, revision: 4, placement: { ...placement } }); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(1)
  await bridge.dispose(); await bridge.done
})

it('serializes same-generation placement updates so an older open cannot replace the latest', async () => {
  const f = fixture(), bridge = await activateCommitted(f)
  const opening = deferred<undefined>()
  vi.mocked(f.desktop.open).mockImplementationOnce(async ({ generation }) => { await opening.promise; return { generation } })
  const first = { x: 10, y: 20, width: 320, height: 320 }
  const last = { x: 50, y: 60, width: 320, height: 320 }
  f.push({ ...f.first, revision: 4, placement: first }); await flush()
  f.push({ ...f.first, revision: 5, placement: last }); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(2)
  opening.resolve(undefined); await flush()
  expect(f.desktop.open).toHaveBeenCalledTimes(3)
  expect(f.desktop.open).toHaveBeenLastCalledWith({ generation: 2, bounds: last, visible: true, sizePercent: 20 })
  await bridge.dispose(); await bridge.done
})

it('subscribes before opening, forwards only owner assets, and commits only after native preparation', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'dmlkZW8=', digest: 'digest' })
  await flush()
  expect(f.desktop.present).toHaveBeenCalledWith(expect.objectContaining({ generation: 2, requestId: 'candidate', assets: [{ name: 'idle', role: 'idle', mime: 'video/webm', dataBase64: 'dmlkZW8=', digest: 'digest' }] }))
  expect(f.remote.confirmAppearance).not.toHaveBeenCalled()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
  await flush()
  expect(f.remote.confirmAppearance).toHaveBeenCalledWith('candidate', true, '', expect.any(AbortSignal))
  expect(f.desktop.activate).toHaveBeenCalledWith({ generation: 2, requestId: 'candidate', appearanceRevision: 1 })
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledWith(null, 2, expect.any(AbortSignal))
  await bridge.dispose(); await bridge.done
})

it('confirms failed native preparation even when the broker has already released its failed candidate', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'dmlkZW8=', digest: 'digest' })
  await flush()
  vi.mocked(f.desktop.discard).mockRejectedValue(new Error('pet discard identity mismatch'))
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: false, reason: 'decode-error' })
  await flush()
  expect(f.remote.confirmAppearance).toHaveBeenCalledWith('candidate', false, 'decode-error', expect.any(AbortSignal))
  expect(f.onError).not.toHaveBeenCalled()
  expect(f.desktop.activate).not.toHaveBeenCalled()
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('rejects late assets when a newer Host generation replaces the candidate', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  f.push({ ...f.first, enabled: false, renderer: { generation: 3, ready: false }, pendingAppearance: null })
  await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'old', digest: 'old' })
  await flush()
  expect(f.desktop.present).not.toHaveBeenCalled()
  expect(f.desktop.hide).toHaveBeenCalled()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true })
  expect(f.remote.confirmAppearance).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('rejects a failed candidate without committing it and ignores stale native close events', async () => {
  const f = fixture(), bridge = f.start()
  await flush(); f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: false, reason: 'decode failed' })
  await flush()
  expect(f.remote.confirmAppearance).toHaveBeenCalledWith('candidate', false, 'decode failed', expect.any(AbortSignal))
  expect(f.onError).not.toHaveBeenCalled()
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  f.emit({ type: 'closed', generation: 1 })
  expect(f.remote.rendererDetached).not.toHaveBeenCalled()
  f.emit({ type: 'closed', generation: 2 })
  await flush()
  expect(f.remote.rendererDetached).toHaveBeenCalledWith(2, expect.any(AbortSignal))
  await bridge.dispose(); await bridge.done
})

it('cancels asset reads and removes the native subscription at disposal', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  const signal = vi.mocked(f.remote.asset).mock.calls[0]![3]
  await bridge.dispose(); await bridge.done
  expect(signal.aborted).toBe(true)
  expect(f.unsubscribe).toHaveBeenCalledOnce()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'late', digest: 'late' }); await flush()
  expect(f.desktop.present).not.toHaveBeenCalled()
})

it('binds an explicit call to a fresh Session through the existing voice service', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  f.emit({ type: 'call-request', generation: 2, requestId: 'call-1' }); await flush()
  expect(f.newSession).toHaveBeenCalledOnce()
  expect(f.voice.sessionOf).toHaveBeenCalledWith('call-session')
  expect(f.callSession.start).toHaveBeenCalledOnce()
  expect(f.remote.sendInput).not.toHaveBeenCalled()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'connecting', generation: 2 }))
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'connected', sessionId: 'call-session' }))
  f.emit({ type: 'call-control', generation: 2, action: 'hangup' }); await flush()
  expect(f.callSession.stop).toHaveBeenCalledOnce()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'ended' }))
  await bridge.dispose(); await bridge.done
})

it('serializes placement writes and persists the latest drag coordinates against the owner receipt revision', async () => {
  const f = fixture(), saved = deferred<PetView>()
  f.remote.configure = vi.fn().mockImplementationOnce(async () => await saved.promise).mockResolvedValue({ ...f.first, revision: 5 })
  const bridge = f.start(); await flush()
  const first = { x: 10, y: 20, width: 320, height: 320 }, last = { ...first, x: 90 }
  f.emit({ type: 'placement', generation: 2, bounds: first })
  f.emit({ type: 'placement', generation: 2, bounds: last })
  await flush()
  expect(f.remote.configure).toHaveBeenCalledTimes(1)
  saved.resolve({ ...f.first, revision: 4, placement: first }); await flush()
  expect(f.remote.configure).toHaveBeenLastCalledWith({ placement: last }, 4, expect.any(AbortSignal))
  await bridge.dispose(); await bridge.done
})

it('starts a call Session even when no bound Session is stored', async () => {
  const f = fixture(); f.first.boundSessionId = null
  const bridge = f.start(); await flush()
  f.emit({ type: 'call-request', generation: 2, requestId: 'call-unbound' }); await flush()
  expect(f.newSession).toHaveBeenCalledOnce()
  expect(f.callSession.start).toHaveBeenCalledOnce()
  expect(f.onError).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('reports chat sending and sent states and opens the actual Session', async () => {
  const f = fixture()
  f.remote.sendInput = undefined as never
  const bridge = f.start(); await flush()
  f.emit({ type: 'input-request', attemptId: 'attempt-test', generation: 2, text: '你好', requestId: 'input-1' }); await flush()
  expect(f.startChat).toHaveBeenCalledWith('你好', 'input-1', expect.any(AbortSignal))
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'sending', generation: 2, requestId: 'input-1', attemptId: 'attempt-test' }))
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'sent', sessionId: 'new-session', requestId: 'input-1', attemptId: 'attempt-test' }))
  expect(f.openSession).toHaveBeenCalledWith('new-session')
  await bridge.dispose(); await bridge.done
})

it('visible-fails a chat send without inventing success', async () => {
  const f = fixture()
  f.remote.sendInput = undefined as never
  f.startChat.mockRejectedValueOnce(new Error('offline'))
  const bridge = f.start(); await flush()
  f.emit({ type: 'input-request', attemptId: 'attempt-test', generation: 2, text: '你好', requestId: 'input-fail' }); await flush()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ chat: 'failed', text: '发送失败，可重试。', requestId: 'input-fail', attemptId: 'attempt-test' }))
  expect(f.openSession).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('reports a call failure when the voice module is absent and never marks it connected', async () => {
  const f = fixture()
  const bridge = startPetDesktopBridge({ remote: f.remote, desktop: f.desktop, failureText: '桌宠操作失败', actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话', queryBalance: vi.fn(async () => null), startChat: f.startChat, newSession: f.newSession,
    openSession: f.openSession, onError: f.onError })
  await flush()
  f.emit({ type: 'call-request', generation: 2, requestId: 'no-voice' }); await flush()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'failed', text: '语音模块尚未接通。' }))
  expect(f.callSession.start).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('prepares a first imported candidate while disabled and unbound without making the pet visible', async () => {
  const f = fixture(); f.first.enabled = false; f.first.boundSessionId = null
  const bridge = f.start(); await flush()
  expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ generation: 2, visible: false }))
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  expect(f.desktop.present).toHaveBeenCalled()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
  expect(f.remote.confirmAppearance).toHaveBeenCalledWith('candidate', true, '', expect.any(AbortSignal))
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledWith(null, 2, expect.any(AbortSignal))
  expect(f.desktop.hide).toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('discards a prepared candidate on durable save failure and never activates it', async () => {
  const f = fixture()
  f.remote.confirmAppearance = vi.fn(async () => { throw new Error('disk full') })
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
  expect(f.desktop.activate).not.toHaveBeenCalled()
  expect(f.desktop.discard).toHaveBeenCalledWith({ generation: 2, requestId: 'candidate', appearanceRevision: 1 })
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  await bridge.dispose(); await bridge.done
})

it('requires the exact activated identity and reports readiness only once', async () => {
  const f = fixture()
  const greeting = '见到你啦。'
  vi.mocked(f.remote.rendererReady).mockResolvedValue({
    ...f.first, appearance: f.first.pendingAppearance, pendingAppearance: null,
    renderer: { generation: 2, ready: true },
    startupGreeting: { greetingId: 'first-greeting', generation: 2, text: greeting, expiresAt: Date.now() + 10_000 },
  })
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
  for (const event of [
    { type: 'activated' as const, generation: 1, requestId: 'candidate', appearanceRevision: 1 },
    { type: 'activated' as const, generation: 2, requestId: 'old', appearanceRevision: 1 },
    { type: 'activated' as const, generation: 2, requestId: 'candidate', appearanceRevision: 0 },
  ]) f.emit(event)
  await flush()
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: greeting }))
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledTimes(1)
  expect(f.desktop.notice).toHaveBeenCalledExactlyOnceWith({ generation: 2, text: greeting })
  await bridge.dispose(); await bridge.done
})

it('resumes a committed appearance without another durable confirmation and waits for activation', async () => {
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance; f.first.pendingAppearance = null
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
  expect(f.remote.confirmAppearance).not.toHaveBeenCalled()
  expect(f.desktop.activate).toHaveBeenCalledWith({ generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledOnce()
  await bridge.dispose(); await bridge.done
})

it('accepts an authoritative committed frame while confirm is in flight without duplicate activation', async () => {
  const f = fixture(), response = deferred<PetView>()
  f.remote.confirmAppearance = vi.fn(async () => await response.promise)
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
  const committed = { ...f.first, revision: 4, appearance: f.first.pendingAppearance, pendingAppearance: null }
  f.push(committed); await flush()
  expect(f.desktop.activate).toHaveBeenCalledTimes(1)
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  response.resolve(committed); await flush()
  expect(f.desktop.activate).toHaveBeenCalledTimes(1)
  f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledOnce()
  await bridge.dispose(); await bridge.done
})

it('prepares a fresh resume after a discarded candidate is later proven committed by the owner watch', async () => {
  const f = fixture()
  f.remote.confirmAppearance = vi.fn(async () => { throw new Error('confirmation response lost') })
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
  expect(f.desktop.discard).toHaveBeenCalledOnce()
  f.push({ ...f.first, revision: 4, appearance: f.first.pendingAppearance, pendingAppearance: null }); await flush()
  expect(f.desktop.present).toHaveBeenCalledTimes(2)
  expect(f.desktop.present).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'resume:1' }))
  f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
  expect(f.desktop.activate).toHaveBeenCalledWith({ generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
  expect(f.remote.rendererReady).not.toHaveBeenCalled()
  f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
  expect(f.remote.rendererReady).toHaveBeenCalledOnce()
  await bridge.dispose(); await bridge.done
})

it('detaches the owned lease with an independent signal before hiding and withdrawing native events', async () => {
  const f = fixture(), detached = deferred<PetView>()
  f.remote.rendererDetached = vi.fn(async () => await detached.promise)
  const bridge = f.start(); await flush()
  const disposal = bridge.dispose(); await flush()
  expect(disposal).toBeInstanceOf(Promise)
  expect(f.remote.rendererDetached).toHaveBeenCalledWith(2, expect.any(AbortSignal))
  expect(vi.mocked(f.remote.rendererDetached).mock.calls[0]![1].aborted).toBe(false)
  expect(f.desktop.hide).not.toHaveBeenCalled()
  expect(f.unsubscribe).not.toHaveBeenCalled()
  expect(bridge.dispose()).toBe(disposal)
  detached.resolve({ ...f.first, renderer: { generation: 3, ready: false } })
  await disposal; await bridge.done
  expect(f.remote.rendererDetached).toHaveBeenCalledTimes(1)
  expect(f.desktop.hide).toHaveBeenCalledOnce()
  expect(f.unsubscribe).toHaveBeenCalledOnce()
})

it('settles teardown failure after hiding and unsubscribing instead of losing the rejection', async () => {
  const f = fixture(), error = new Error('owner offline')
  f.remote.rendererDetached = vi.fn(async () => { throw error })
  const bridge = f.start(); await flush()
  await expect(bridge.dispose()).rejects.toBe(error)
  expect(f.desktop.hide).toHaveBeenCalledOnce()
  expect(f.unsubscribe).toHaveBeenCalledOnce()
  expect(f.onError).toHaveBeenCalledWith(error)
  await bridge.done
})

it('bounds lease cleanup even when the owner ignores cancellation', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture()
    f.remote.rendererDetached = vi.fn(async () => await new Promise<PetView>(() => {}))
    const bridge = f.start(); await flush()
    const outcome = Promise.resolve(bridge.dispose()).then(() => null, (error: unknown) => error)
    await vi.advanceTimersByTimeAsync(3001)
    expect(await outcome).toBeInstanceOf(Error)
    expect(vi.mocked(f.remote.rendererDetached).mock.calls[0]![1].aborted).toBe(true)
    expect(f.desktop.hide).toHaveBeenCalledOnce()
    expect(f.unsubscribe).toHaveBeenCalledOnce()
    await bridge.done
  } finally { vi.useRealTimers() }
})

it.each(['end', 'reject'] as const)('awaits native teardown and cancels projection when the owner watch unexpectedly %s', async (mode) => {
  vi.useFakeTimers()
  const f = fixture(), stopWatch = deferred<undefined>(), hidden = deferred<undefined>()
  const failure = new Error('pet owner unloaded')
  f.remote.watch = async function* () {
    yield f.first
    await stopWatch.promise
    if (mode === 'reject') throw failure
  }
  f.desktop.hide = vi.fn(async () => { await hidden.promise })
  const bridge = f.start(); await flush()
  const assetSignal = vi.mocked(f.remote.asset).mock.calls[0]![3]
  let settled = false
  void bridge.done.then(() => { settled = true })
  try {
    stopWatch.resolve(undefined); await flush()
    expect(f.desktop.hide).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1750); await flush()
    expect(f.desktop.hide).toHaveBeenCalledOnce()
    expect(assetSignal.aborted).toBe(true)
    expect(settled).toBe(false)
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'late', digest: 'late' }); await flush()
    expect(f.desktop.present).not.toHaveBeenCalled()
    f.emit({ type: 'call-request', generation: 2, requestId: 'after-unload' }); await flush()
    expect(f.remote.sendInput).not.toHaveBeenCalled()
    hidden.resolve(undefined); await bridge.done
    expect(f.unsubscribe).toHaveBeenCalledOnce()
    expect(f.remote.rendererDetached).not.toHaveBeenCalled()
    if (mode === 'reject') expect(f.onError).toHaveBeenCalledWith(failure)
    await bridge.dispose()
    expect(f.desktop.hide).toHaveBeenCalledOnce()
    expect(f.unsubscribe).toHaveBeenCalledOnce()
  } finally {
    hidden.resolve(undefined)
    await bridge.dispose()
    vi.useRealTimers()
  }
})

it('reports a rejected action request in place without poisoning the carrier', async () => {
  const f = fixture(), bridge = f.start()
  await flush()
  const appearance = { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle', role: 'idle' as const }, { name: 'wave', role: 'action' as const }] }
  f.push({ ...f.first, enabled: true, pendingAppearance: null, appearance, renderer: { generation: 2, ready: true }, command: null })
  await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
  await flush()
  vi.mocked(f.remote.play).mockRejectedValue(new Error('pet: command busy'))
  f.emit({ type: 'action-request', generation: 2, name: 'wave' })
  await flush()
  expect(f.onError).not.toHaveBeenCalled()
  expect(f.desktop.notice).toHaveBeenCalledWith({ generation: 2, text: '动作未执行' })
  await bridge.dispose(); await bridge.done
})

function multiFixture() {
  const alpha = fixture(), beta = fixture()
  const listeners = new Set<(event: PetDesktopEvent) => void>()
  const desktop: PetDesktopApi = {
    open: vi.fn<PetDesktopApi['open']>(async ({ generation }) => ({ generation })),
    hide: vi.fn(async () => {}), present: vi.fn(async () => {}), activate: vi.fn(async () => {}),
    discard: vi.fn(async () => {}), command: vi.fn(async () => {}), notice: vi.fn(async () => {}),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const emit = (event: PetDesktopEvent): void => { for (const listener of [...listeners]) listener(event) }
  const start = (source: ReturnType<typeof fixture>, petId: string, voiceCoordinator?: PetVoiceCoordinator) => startPetDesktopBridge({
    petId, remote: source.remote, desktop, failureText: '桌宠操作失败', actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话', queryBalance: vi.fn(async () => null), startChat: source.startChat,
    newSession: alpha.newSession, openSession: alpha.openSession, voice: () => alpha.voice, onError: source.onError,
    ...(voiceCoordinator === undefined ? {} : { voiceCoordinator }),
  })
  const sharedVoice = (
    voice: () => bridgeModule.PetVoiceControl = () => alpha.voice,
    watchActivity?: (listener: () => void) => () => void,
  ): PetVoiceCoordinator | undefined => {
    const create = Reflect.get(bridgeModule, 'createPetVoiceCoordinator') as ((options: {
      desktop: PetDesktopApi
      newSession: typeof alpha.newSession
      openSession: typeof alpha.openSession
      voice: typeof voice
      watchActivity?: typeof watchActivity
      sessionFailedText: string
      onError: typeof alpha.onError
    }) => PetVoiceCoordinator) | undefined
    return create?.({
      desktop, newSession: alpha.newSession, openSession: alpha.openSession,
      voice, ...(watchActivity === undefined ? {} : { watchActivity }), sessionFailedText: '无法打开新会话', onError: alpha.onError,
    })
  }
  return { alpha, beta, desktop, emit, start, sharedVoice }
}

it('multi-bridge tags native requests and isolates readiness for matching appearances and generations', async () => {
  const f = multiFixture(), a = f.start(f.alpha, 'alpha'), b = f.start(f.beta, 'beta')
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'digest-a' })
    f.beta.asset.resolve({ mime: 'video/webm', dataBase64: 'b', digest: 'digest-b' })
    await flush()
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
    expect(f.desktop.present).toHaveBeenCalledTimes(1)
    expect(f.desktop.present).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', requestId: 'candidate', generation: 2 }))
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 2 }))
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', generation: 2 }))
    f.emit({ type: 'ready', generation: 2 }); await flush()
    expect(f.desktop.present).toHaveBeenCalledTimes(1)
    f.emit({ type: 'ready', petId: 'beta', generation: 2 }); await flush()
    expect(f.desktop.present).toHaveBeenCalledTimes(2)
    expect(f.desktop.present).toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', requestId: 'candidate', generation: 2 }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]) }
})

it('multi-bridge ignores untagged and other-pet preparation and activation receipts', async () => {
  const f = multiFixture(), a = f.start(f.alpha, 'alpha'), b = f.start(f.beta, 'beta')
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.beta.asset.resolve({ mime: 'video/webm', dataBase64: 'b', digest: 'b' })
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 })
    f.emit({ type: 'ready', petId: 'beta', generation: 2 }); await flush()
    const prepared = { type: 'prepared' as const, generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }
    f.emit(prepared); await flush()
    expect(f.alpha.remote.confirmAppearance).not.toHaveBeenCalled()
    expect(f.beta.remote.confirmAppearance).not.toHaveBeenCalled()
    f.emit({ ...prepared, petId: 'alpha' }); await flush()
    expect(f.alpha.remote.confirmAppearance).toHaveBeenCalledOnce()
    expect(f.beta.remote.confirmAppearance).not.toHaveBeenCalled()
    expect(f.desktop.activate).toHaveBeenCalledWith({ petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
    f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
    expect(f.alpha.remote.rendererReady).toHaveBeenCalledOnce()
    expect(f.beta.remote.rendererReady).not.toHaveBeenCalled()
    f.emit({ ...prepared, petId: 'beta' }); await flush()
    f.emit({ type: 'activated', petId: 'beta', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
    expect(f.beta.remote.rendererReady).toHaveBeenCalledOnce()
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]) }
})

it('multi-bridge checks receipt pet identity and ignores untagged or other-pet events', async () => {
  const f = multiFixture(), a = f.start(f.alpha, 'alpha'), b = f.start(f.beta, 'beta')
  try {
    await flush()
    const receipt = { petId: 'alpha', sessionId: 's1', playbackId: 'p1', commandId: 'c1',
      appearanceRevision: 1, rendererGeneration: 2, status: 'playing' } as PetPlaybackReceipt
    f.emit({ type: 'receipt', petId: 'alpha', generation: 2, report: { ...receipt, petId: 'beta' as PetPlaybackReceipt['petId'] } })
    f.emit({ type: 'receipt', generation: 2, report: receipt }); await flush()
    expect(f.alpha.remote.report).not.toHaveBeenCalled()
    expect(f.beta.remote.report).not.toHaveBeenCalled()
    f.emit({ type: 'receipt', petId: 'alpha', generation: 2, report: receipt }); await flush()
    expect(f.alpha.remote.report).toHaveBeenCalledOnce()
    expect(f.beta.remote.report).not.toHaveBeenCalled()
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]) }
})

it('fences a pet bridge to its owner claim for events, commands, and cleanup', async () => {
  const f = multiFixture()
  f.alpha.remote.sendInput = undefined as never
  const bridge = startPetDesktopBridge({
    petId: 'alpha', ownerToken: 'owner-new', remote: f.alpha.remote, desktop: f.desktop,
    failureText: '桌宠操作失败', actionFailedText: '动作未执行', sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null), startChat: f.alpha.startChat, newSession: f.alpha.newSession,
    openSession: f.alpha.openSession, voice: () => f.alpha.voice, onError: f.alpha.onError,
  })
  try {
    await flush()
    expect(f.desktop.open).toHaveBeenCalledWith(expect.objectContaining({ ownerToken: 'owner-new', petId: 'alpha', generation: 2 }))
    f.emit({ type: 'input-request', attemptId: 'attempt-test', ownerToken: 'owner-old', petId: 'alpha', generation: 2, text: '旧输入', requestId: 'old' })
    await flush()
    expect(f.alpha.startChat).not.toHaveBeenCalled()
    f.emit({ type: 'input-request', attemptId: 'attempt-test', ownerToken: 'owner-new', petId: 'alpha', generation: 2, text: '当前输入', requestId: 'new' })
    await flush()
    expect(f.alpha.startChat).toHaveBeenCalledOnce()
    await bridge.dispose(); await bridge.done
    expect(f.desktop.hide).toHaveBeenCalledWith('alpha', 2, 'owner-new')
  } finally { await bridge.dispose(); await bridge.done }
})

it('multi-bridge detaches and hides only its own pet while the other keeps sending input', async () => {
  const f = multiFixture()
  f.alpha.remote.sendInput = undefined as never
  f.beta.remote.sendInput = undefined as never
  const a = f.start(f.alpha, 'alpha'), b = f.start(f.beta, 'beta')
  try {
    await flush()
    f.emit({ type: 'closed', petId: 'alpha', generation: 2 }); await flush()
    expect(f.alpha.remote.rendererDetached).toHaveBeenCalledOnce()
    expect(f.beta.remote.rendererDetached).not.toHaveBeenCalled()
    f.emit({ type: 'closed', generation: 2 }); await flush()
    expect(f.beta.remote.rendererDetached).not.toHaveBeenCalled()
    await a.dispose(); await a.done
    expect(f.desktop.hide).toHaveBeenCalledWith('alpha')
    expect(f.desktop.hide).not.toHaveBeenCalledWith('beta')
    f.emit({ type: 'input-request', attemptId: 'attempt-test', petId: 'beta', generation: 2, text: '继续', requestId: 'input-beta' }); await flush()
    expect(f.beta.startChat).toHaveBeenCalledWith('继续', 'input-beta', expect.any(AbortSignal))
    expect(f.alpha.startChat).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', chat: 'sent', sessionId: 'new-session' }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]) }
})

it('multi-bridge uses its own target for failed preparation, discard and error notice', async () => {
  const f = multiFixture()
  f.alpha.remote.confirmAppearance = vi.fn(async () => { throw new Error('disk full') })
  const a = f.start(f.alpha, 'alpha'), b = f.start(f.beta, 'beta')
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    expect(f.desktop.discard).toHaveBeenCalledWith({ petId: 'alpha', generation: 2, requestId: 'candidate', appearanceRevision: 1 })
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', text: '桌宠操作失败' }))
    expect(f.beta.remote.confirmAppearance).not.toHaveBeenCalled()
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]) }
})

it('reserves a pending pet call for its origin before the Session is created', async () => {
  const f = multiFixture(), session = deferred<never>(), coordinator = f.sharedVoice()
  f.alpha.newSession.mockImplementation(async () => await session.promise)
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    const creations = f.alpha.newSession.mock.calls.length
    session.resolve('call-session' as never); await flush()
    expect(creations).toBe(1)
    expect(f.alpha.voice.sessionOf).toHaveBeenCalledTimes(1)
    expect(f.alpha.voice.sessionOf).toHaveBeenCalledWith('call-session')
    expect(f.alpha.callSession.start).toHaveBeenCalledTimes(1)
    expect(f.alpha.callSession.start).toHaveBeenCalledWith({ pet: true, petId: 'alpha' })
    expect(f.alpha.openSession).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'connected', sessionId: 'call-session' }))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'failed', text: '其他入口正在通话，请先在那里挂断。' }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'connected' }))
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.5 }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'speaking', sessionId: 'call-session' }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'speaking' }))
  } finally {
    session.resolve('call-session' as never)
    await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose()
  }
})

it('rejects attempts by a second pet to interrupt or end a live call, and releases it when its owner exits', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' }); await flush()
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    f.emit({ type: 'call-control', petId: 'beta', generation: 2, action: 'interrupt' }); await flush()
    f.emit({ type: 'call-control', petId: 'beta', generation: 2, action: 'hangup' }); await flush()
    expect(f.alpha.callSession.interrupt).not.toHaveBeenCalled()
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()
    await a.dispose(); await a.done
    expect(f.alpha.callSession.stop).toHaveBeenCalledTimes(1)
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', generation: 2, call: 'ended' }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('notifies only the calling pet and stops once on an explicit hangup', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'hangup' }); await flush()
    expect(f.alpha.callSession.stop).toHaveBeenCalledTimes(1)
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 2, call: 'ended' }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'ended' }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('shared-pet-voice ignores a Session created after the last participant closes', async () => {
  const f = multiFixture(), session = deferred<never>(), coordinator = f.sharedVoice()
  f.alpha.newSession.mockImplementation(async () => await session.promise)
  const a = f.start(f.alpha, 'alpha', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' }); await flush()
    await a.dispose(); await a.done
    session.resolve('call-session' as never); await flush()
    expect(f.alpha.voice.sessionOf).not.toHaveBeenCalled()
    expect(f.alpha.callSession.start).not.toHaveBeenCalled()
    expect(f.alpha.openSession).not.toHaveBeenCalled()
  } finally { session.resolve('call-session' as never); await a.dispose(); await a.done; await coordinator?.dispose() }
})

it('reports a Session creation failure to the initiating pet only', async () => {
  const f = multiFixture(), session = deferred<never>(), coordinator = f.sharedVoice()
  f.alpha.newSession.mockImplementation(async () => await session.promise)
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    const creations = f.alpha.newSession.mock.calls.length
    session.reject(new Error('offline')); await flush()
    expect(creations).toBe(1)
    expect(f.alpha.voice.sessionOf).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'failed', text: '无法打开新会话' }))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'failed', text: '其他入口正在通话，请先在那里挂断。' }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('an external stop ends only the initiating pet call and permits another call', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  f.alpha.callSession.start.mockImplementation(async () => { f.alpha.setCallState({ phase: 'connecting' }) })
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    f.alpha.setCallState({ phase: 'idle' }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 2, call: 'ended' }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'ended' }))
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-next' }); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(2)
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('shared-pet-voice coalesces repeated level updates, keeps speaking:true across breath gaps, and emits speaking:false on drain', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.5 })
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.8 })
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.9 })
    // Mid-sentence breath gap (<= 0.01): level drops to 0 while speaking stays true.
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.004 }); await flush()
    const speaking = vi.mocked(f.desktop.notice).mock.calls.filter(([message]) => message.call === 'speaking')
    expect(speaking.map(([message]) => message.petId)).toEqual(['alpha'])
    expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', speaking: true, level: 0.8 }))
    expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', speaking: true, level: 0.9 }))
    expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', speaking: true, level: 0 }))
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', speaking: false }))
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', kind: 'speaking', speaking: true }))
    // Exiting speaking right after a 0-level breath gap must still emit speaking: false, level: 0.
    f.alpha.setCallState({ phase: 'listening', outputLevel: 0 }); await flush()
    expect(f.desktop.command).toHaveBeenLastCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', speaking: false, level: 0 }))
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('only the initiating pet can mute, unmute or receive the mute state', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  let muted = false
  f.alpha.callSession.toggleMute.mockImplementation(() => {
    muted = !muted
    f.alpha.setCallState({ phase: muted ? 'muted' : 'listening', muted })
  })
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' }); await flush()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'mute' }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'connected', muted: true }))
    f.emit({ type: 'call-control', petId: 'beta', generation: 2, action: 'mute' }); await flush()
    expect(f.alpha.callSession.toggleMute).toHaveBeenCalledTimes(1)
    expect(muted).toBe(true)
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', call: 'connected' }))
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'mute' }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'connected', muted: false }))
    expect(f.alpha.callSession.toggleMute).toHaveBeenCalledTimes(2)
  } finally { await Promise.all([a.dispose(), b.dispose()]); await Promise.all([a.done, b.done]); await coordinator?.dispose() }
})

it('shared-pet-voice bounds disposal when stop never settles and fences later calls', async () => {
  vi.useFakeTimers()
  const f = multiFixture(), stopped = deferred<undefined>(), coordinator = f.sharedVoice()
  f.alpha.callSession.stop.mockImplementationOnce(async () =>{  await stopped.promise })
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  let disposal: Promise<unknown> | undefined
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' }); await flush()
    let settled = false
    disposal = a.dispose().then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(3500); await flush()
    expect(settled).toBe(true)
    expect(f.desktop.hide).toHaveBeenCalledWith('alpha')
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' })
    await vi.advanceTimersByTimeAsync(3000); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) =>
      notice.petId === 'beta' && notice.call === 'failed' && /停止.*未确认/u.test(notice.text))).toBe(true)
    stopped.resolve(undefined); await flush()
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b-retry' }); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(2)
  } finally {
    stopped.resolve(undefined); await flush()
    await disposal; await Promise.all([a.dispose(), b.dispose()].map(task => task.catch(() => {})))
    await Promise.all([a.done, b.done]); await coordinator?.dispose(); vi.useRealTimers()
  }
})

it('shared-pet-voice fences a failed stop until an explicit successful retry', async () => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  f.alpha.callSession.stop.mockRejectedValueOnce(new Error('stop failed')).mockImplementationOnce(async () => {})
  const a = f.start(f.alpha, 'alpha', coordinator), b = f.start(f.beta, 'beta', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'hangup' }); await flush()
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) =>
      notice.petId === 'alpha' && notice.call === 'failed' && /停止.*未确认/u.test(notice.text))).toBe(true)
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'ended' }))
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'retry-stop' }); await flush()
    expect(f.alpha.callSession.stop).toHaveBeenCalledTimes(2)
    expect(f.alpha.newSession).toHaveBeenCalledTimes(1)
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-after-stop' }); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(2)
  } finally {
    await Promise.allSettled([a.dispose(), b.dispose()])
    await Promise.all([a.done, b.done])
    await coordinator?.dispose()
  }
})

it('voice-confirm keeps the stop fence when a pet mount is recreated', async () => {
  vi.useFakeTimers()
  const f = multiFixture(), stopped = deferred<undefined>()
  f.alpha.callSession.stop.mockImplementationOnce(async () =>{  await stopped.promise })
  let state: 'clear' | 'pending' | 'unknown' = 'clear'
  let previous: { stop(): Promise<void> } | undefined
  let pending: Promise<void> | undefined
  const stopFence = {
    get state() { return state },
    stop(session: { stop(): Promise<void> }): Promise<void> {
      previous = session; state = 'pending'
      const operation = session.stop().then(() => { state = 'clear' }, (error: unknown) => { state = 'unknown'; throw error })
      pending = operation
      return operation
    },
    retry(): Promise<void> {
      if (state === 'pending' && pending !== undefined) return pending
      if (previous === undefined) return Promise.reject(new Error('no confirmed stop target'))
      return this.stop(previous)
    },
  }
  Object.assign(f.alpha.voice, { stopFence })
  const firstCoordinator = f.sharedVoice(), a = f.start(f.alpha, 'alpha', firstCoordinator)
  let b: ReturnType<typeof f.start> | undefined, secondCoordinator: PetVoiceCoordinator | undefined
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'first' }); await flush()
    const finished = a.dispose().catch(() => {})
    await vi.advanceTimersByTimeAsync(3500); await finished; await a.done
    await firstCoordinator?.dispose()
    secondCoordinator = f.sharedVoice()
    b = f.start(f.beta, 'beta', secondCoordinator); await flush()
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'blocked' }); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) =>
      notice.petId === 'beta' && notice.call === 'failed' && /停止.*未确认/u.test(notice.text))).toBe(true)
    stopped.resolve(undefined); await flush()
    f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'after-confirmed' }); await flush()
    expect(f.alpha.newSession).toHaveBeenCalledTimes(2)
  } finally {
    stopped.resolve(undefined); await flush(); await a.dispose().catch(() => {}); await b?.dispose().catch(() => {})
    await a.done; await b?.done; await firstCoordinator?.dispose(); await secondCoordinator?.dispose(); vi.useRealTimers()
  }
})

it.each([false, true])('shared-pet-voice preserves the Session across generation changes with second pet=%s', async (withBeta) => {
  const f = multiFixture(), coordinator = f.sharedVoice()
  f.alpha.first.appearance = f.alpha.first.pendingAppearance; f.alpha.first.pendingAppearance = null; f.alpha.first.renderer.ready = true
  f.beta.first.appearance = f.beta.first.pendingAppearance; f.beta.first.pendingAppearance = null; f.beta.first.renderer.ready = true
  const a = f.start(f.alpha, 'alpha', coordinator), b = withBeta ? f.start(f.beta, 'beta', coordinator) : undefined
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    if (withBeta) f.beta.asset.resolve({ mime: 'video/webm', dataBase64: 'b', digest: 'b' })
    for (const petId of withBeta ? ['alpha', 'beta'] : ['alpha']) {
      f.emit({ type: 'ready', petId, generation: 2 }); await flush()
      f.emit({ type: 'prepared', petId, generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
      f.emit({ type: 'activated', petId, generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    }
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' })
    if (withBeta) f.emit({ type: 'call-request', petId: 'beta', generation: 2, requestId: 'call-b' })
    await flush()
    f.alpha.push({ ...f.alpha.first, renderer: { generation: 3, ready: false } }); await flush()
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'hangup' }); await flush()
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()
    vi.mocked(f.desktop.notice).mockClear()
    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.5, muted: false }); await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 2, call: 'speaking' }))
    if (withBeta) expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'beta', generation: 2, call: 'speaking' }))
    f.emit({ type: 'ready', petId: 'alpha', generation: 3 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', generation: 3, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', generation: 3, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 3, call: 'speaking', sessionId: 'call-session', muted: false }))
    expect(f.alpha.newSession).toHaveBeenCalledTimes(1)
    expect(f.alpha.callSession.start).toHaveBeenCalledTimes(1)
  } finally {
    await Promise.all([a.dispose(), ...(b ? [b.dispose()] : [])].map(task => task.catch(() => {})))
    await Promise.all([a.done, ...(b ? [b.done] : [])]); await coordinator?.dispose()
  }
})


it('limits concurrent asset requests while loading a large appearance', async () => {
  const f = fixture()
  f.first.pendingAppearance!.actions = Array.from({ length: 114 }, (_, index) => ({ name: `action-${index}`, role: index === 0 ? 'idle' as const : 'action' as const }))
  const pending = deferred<PetAsset>()
  vi.mocked(f.remote.asset).mockImplementation(async () => await pending.promise)
  const bridge = f.start(); await flush()
  expect(vi.mocked(f.remote.asset).mock.calls.length).toBeLessThanOrEqual(4)
  pending.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
  for (let i = 0; i < 40; i++) await flush()
  expect(f.remote.asset).toHaveBeenCalledTimes(114)
  await bridge.dispose(); await bridge.done
})

it('discards an in-flight native appearance when its candidate is cancelled without a replacement', async () => {
  const f = fixture()
  const pending = deferred<undefined>()
  vi.mocked(f.desktop.present).mockImplementation(async () =>{  await pending.promise })
  const bridge = f.start(); await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  expect(f.desktop.present).toHaveBeenCalled()
  f.push({ ...f.first, revision: 4, enabled: false, pendingAppearance: null, appearance: null }); await flush()
  expect(f.desktop.discard).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'candidate', appearanceRevision: 1 }))
  pending.resolve(undefined); await bridge.dispose(); await bridge.done
})

it('aborts a pending todo when its panel closes and suppresses the late result', async () => {
  const f = fixture()
  const response = deferred<readonly { id: string; text: string; done: boolean; dueAt: number | null; updatedAt: number }[]>()
  let signal: AbortSignal | undefined
  f.remote.listTodos = (value) => { signal = value; return response.promise }
  f.first.appearance = f.first.pendingAppearance; f.first.pendingAppearance = null; f.first.renderer.ready = true
  const bridge = startPetDesktopBridge({ petId: 'alpha', ownerToken: 'owner', remote: f.remote, desktop: f.desktop,
    failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败', queryBalance: async () => null,
    startChat: f.startChat, newSession: f.newSession, openSession: f.openSession, voice: () => f.voice, onError: f.onError })
  await flush(); f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
  f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
  f.emit({ type: 'todo-request', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'r1', request: { action: 'list' } }); await flush()
  expect(signal?.aborted).toBe(false)
  f.emit({ type: 'todo-cancel', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'r1' }); await flush()
  expect(signal?.aborted).toBe(true)
  response.resolve([{ id: 'x', text: '迟到', done: false, dueAt: null, updatedAt: 1 }]); await flush()
  expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) => notice.todo?.requestId === 'r1')).toBe(false)
  await bridge.dispose(); await bridge.done
})

it('routes personal todo CRUD through the owner and returns correlated results', async () => {
  const f = fixture()
  const rows = [{ id: 'x', text: '练习', done: false, dueAt: null, updatedAt: 1 }]
  f.remote.listTodos = vi.fn(async () => rows)
  f.remote.addTodo = vi.fn(async () => undefined)
  f.remote.updateTodo = vi.fn(async () => undefined)
  f.remote.removeTodo = vi.fn(async () => undefined)
  f.first.appearance = f.first.pendingAppearance; f.first.pendingAppearance = null; f.first.renderer.ready = true
  const bridge = startPetDesktopBridge({ petId: 'alpha', ownerToken: 'owner', remote: f.remote, desktop: f.desktop,
    failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败', queryBalance: async () => null,
    startChat: f.startChat, newSession: f.newSession, openSession: f.openSession, voice: () => f.voice, onError: f.onError })
  await flush(); f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
  f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
  f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
  const send = (requestId: string, request: Extract<PetDesktopEvent, { type: 'todo-request' }>['request']) => {
    f.emit({ type: 'todo-request', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId, request })
  }
  send('list', { action: 'list' }); await flush()
  expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', ownerToken: 'owner', generation: 2, todo: { requestId: 'list', ok: true, items: rows } }))
  send('add', { action: 'add', text: '练习', dueAt: 2000000000000 }); await flush()
  expect(f.remote.addTodo).toHaveBeenCalledWith({ text: '练习', dueAt: 2000000000000 }, expect.any(AbortSignal))
  send('update', { action: 'update', id: 'x', expectedUpdatedAt: 1, patch: { done: true } }); await flush()
  expect(f.remote.updateTodo).toHaveBeenCalledWith('x', { done: true }, 1, expect.any(AbortSignal))
  send('remove', { action: 'remove', id: 'x', expectedUpdatedAt: 1 }); await flush()
  expect(f.remote.removeTodo).toHaveBeenCalledWith('x', 1, expect.any(AbortSignal))
  await bridge.dispose(); await bridge.done
})

it.each(['legacy', 'legacy-muted', 'off', 'display', 'speak'] as const)('delivers startup greeting mode %s independently of chatter broadcast', async (mode) => {
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  f.first.profile.startupGreeting = mode === 'legacy' || mode === 'legacy-muted' ? { enabled: true } : { enabled: true, mode }
  if (mode === 'legacy-muted' || mode === 'speak') f.first.profile.voiceBroadcast = false
  else if (mode === 'display' || mode === 'off') f.first.profile.voiceBroadcast = true
  else delete f.first.profile.voiceBroadcast
  const speech = vi.fn(() => Promise.resolve())
  const onStartupStatus = vi.fn()
  const bridge = startPetDesktopBridge({
    petId: 'alpha', ownerToken: 'owner', remote: f.remote, desktop: f.desktop,
    failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败',
    queryBalance: () => Promise.resolve(null), startChat: f.startChat, newSession: f.newSession,
    speech, onStartupStatus, onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 })
    await flush()
    f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
    await flush()
    f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
    f.emit({ type: 'visibility-state', petId: 'alpha', ownerToken: 'owner', generation: 2, visible: true })
    f.emit({ type: 'sleep-state', petId: 'alpha', ownerToken: 'owner', generation: 2, sleeping: false })
    await flush()
    const shouldSpeak = mode === 'speak' || mode === 'legacy'
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) => notice.petId === 'alpha' && notice.text.length > 0)).toBe(mode !== 'off')
    expect(speech).toHaveBeenCalledTimes(shouldSpeak ? 1 : 0)
    expect(onStartupStatus).toHaveBeenLastCalledWith(mode === 'off' || shouldSpeak ? 'skipped' : 'displayed')
    expect(onStartupStatus).not.toHaveBeenCalledWith('completed')
  } finally { await bridge.dispose(); await bridge.done }
})

it.each(['initially hidden', 'initially asleep', 'reading'])('handles a startup greeting while %s', async (scenario) => {
  vi.useFakeTimers()
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  f.first.profile.startupGreeting = { enabled: true, mode: 'speak' }
  const read = deferred<undefined>()
  const speech = vi.fn<NonNullable<bridgeModule.PetBridgeOptions['speech']>>(async (_text, _signal, onPlaybackStart) => {
    onPlaybackStart?.()
    await read.promise
  })
  const onStartupStatus = vi.fn()
  const bridge = startPetDesktopBridge({
    remote: f.remote, desktop: f.desktop, failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败',
    queryBalance: () => Promise.resolve(null), startChat: f.startChat, newSession: f.newSession,
    speech, onStartupStatus, onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
    f.emit({ type: 'sleep-state', generation: 2, sleeping: scenario === 'initially asleep' })
    f.emit({ type: 'visibility-state', generation: 2, visible: scenario !== 'initially hidden' })
    await flush()
    if (scenario === 'reading') {
      expect(speech).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(11_000)
      expect(speech.mock.calls[0]?.[1].aborted).toBe(false)
      read.resolve(undefined); await flush()
      expect(onStartupStatus).toHaveBeenLastCalledWith('completed')
    } else {
      f.emit({ type: 'sleep-state', generation: 2, sleeping: false })
      f.emit({ type: 'visibility-state', generation: 2, visible: true })
      await flush()
      expect(f.desktop.notice).not.toHaveBeenCalled()
      expect(speech).not.toHaveBeenCalled()
      expect(onStartupStatus).toHaveBeenLastCalledWith('skipped')
    }
  } finally { read.resolve(undefined); await bridge.dispose(); await bridge.done; vi.useRealTimers() }
})

it('triggers startup greeting once per launch with mouth animation and suppresses speech when silent', async () => {
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  f.first.profile.voiceBroadcast = true
  f.first.profile.startupGreeting = { enabled: true }
  const greeted = new Set<string>()
  let finishSpeech!: () => void
  const speechDone = new Promise<void>((resolve) => { finishSpeech = resolve })
  const speech = vi.fn(async (_text: string, _signal: AbortSignal, onPlaybackStart?: () => void) => {
    onPlaybackStart?.()
    await speechDone
  })

  const bridge = startPetDesktopBridge({
    petId: 'alpha',
    ownerToken: 'owner',
    remote: f.remote,
    desktop: f.desktop,
    failureText: '失败',
    actionFailedText: '失败',
    sessionFailedText: '失败',
    queryBalance: async () => null,
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => f.voice,
    speech,
    startupGreetedPets: greeted,
    onError: f.onError,
  })
  await flush()
  f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
  await flush()
  f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 })
  await flush()
  f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
  await flush()
  f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
  await flush()

  expect(greeted.has('alpha')).toBe(true)
  expect(speech).toHaveBeenCalledTimes(1)
  expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', generation: 2, speaking: true }))

  const start = vi.mocked(f.desktop.command).mock.calls.map(([cmd]) => cmd)
    .find(cmd => cmd.kind === 'speaking' && cmd.speaking)
  if (start?.kind !== 'speaking' || start.caption === undefined) throw new Error('missing speech caption')
  expect(start.caption.id.length).toBeGreaterThan(0)
  expect(start.caption.text?.length).toBeGreaterThan(0)

  // Stopping via stop-request aborts in-flight speech immediately and closes the mouth.
  f.emit({ type: 'stop-request', petId: 'alpha', ownerToken: 'owner', generation: 2 })
  await flush()
  expect(f.desktop.command).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', kind: 'speaking', generation: 2, speaking: false }))
  finishSpeech()
  await flush()

  // Re-opening a second bridge sharing startupGreetedPets does not repeat the greeting in the same launch.
  await bridge.dispose()
  await bridge.done
  speech.mockClear()
  const f2 = fixture()
  f2.first.appearance = f2.first.pendingAppearance
  f2.first.pendingAppearance = null
  f2.first.renderer.ready = true
  f2.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
  const second = startPetDesktopBridge({
    petId: 'alpha',
    ownerToken: 'owner',
    remote: f2.remote,
    desktop: f2.desktop,
    failureText: '失败',
    actionFailedText: '失败',
    sessionFailedText: '失败',
    queryBalance: async () => null,
    startChat: f2.startChat,
    newSession: f2.newSession,
    openSession: f2.openSession,
    voice: () => f2.voice,
    speech,
    startupGreetedPets: greeted,
    onError: f2.onError,
  })
  await flush()
  f2.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 })
  await flush()
  f2.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
  await flush()
  f2.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
  await flush()
  expect(speech).not.toHaveBeenCalled()
  await second.dispose()
  await second.done
})

it('formats call phase status through injected locale t in both single-pet bridge and shared coordinator', async () => {
  const { en } = await import('../src/client/locales.ts')
  const t = (key: keyof typeof en) => en[key]
  const single = fixture()
  const singleBridge = startPetDesktopBridge({
    remote: single.remote,
    desktop: single.desktop,
    t,
    failureText: 'failed',
    actionFailedText: 'action failed',
    sessionFailedText: 'no session',
    queryBalance: async () => null,
    startChat: single.startChat,
    newSession: single.newSession,
    openSession: single.openSession,
    voice: () => single.voice,
    onError: single.onError,
  })
  await flush()
  single.emit({ type: 'call-request', generation: 2, requestId: 'call-en-1' })
  await flush()
  expect(single.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'connected', text: en.callActive }))
  single.setCallState({ phase: 'working' })
  await flush()
  expect(single.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'connected', text: en.callWorking }))
  single.setCallState({ phase: 'muted', muted: true })
  await flush()
  expect(single.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'connected', text: en.callMuted, muted: true }))
  single.setCallState({ phase: 'speaking', outputLevel: 0.5 })
  await flush()
  expect(single.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'speaking', text: en.callSpeaking }))
  await singleBridge.dispose()
  await singleBridge.done

  const shared = fixture()
  const coordinator = bridgeModule.createPetVoiceCoordinator({
    desktop: shared.desktop,
    ownerToken: 'owner-en',
    t,
    newSession: shared.newSession,
    openSession: shared.openSession,
    voice: () => shared.voice,
    sessionFailedText: 'no session',
    onError: shared.onError,
  })
  const participant = coordinator.participant('alpha')
  await participant.join(2)
  await flush()
  expect(shared.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'connected', text: en.callActive }))
  shared.setCallState({ phase: 'speaking', outputLevel: 0.6 })
  await flush()
  expect(shared.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', call: 'speaking', text: en.callSpeaking }))
  await coordinator.dispose()
})

it('waits for an in-flight ownerFence stop instead of emitting false stop-unconfirmed on idle', async () => {
  const f = multiFixture(), stopDeferred = deferred<undefined>()
  let state: 'clear' | 'pending' | 'unknown' = 'clear'
  const stopFence = {
    get state() { return state },
    stop(session: { stop(): Promise<void> }): Promise<void> {
      state = 'pending'
      return session.stop()
    },
    retry: vi.fn(async () => { await stopDeferred.promise; state = 'clear' }),
  }
  Object.assign(f.alpha.voice, { stopFence })
  const coordinator = f.sharedVoice()
  const a = f.start(f.alpha, 'alpha', coordinator)
  try {
    await flush()
    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'call-a' }); await flush()
    vi.mocked(f.desktop.notice).mockClear()

    // Simulate LiveClientSession.initiateStop(): fence enters 'pending' before phase patches to 'idle'.
    state = 'pending'
    f.alpha.setCallState({ phase: 'idle' }); await flush()
    expect(stopFence.retry).toHaveBeenCalledOnce()
    expect(vi.mocked(f.desktop.notice).mock.calls.some(([notice]) =>
      notice.petId === 'alpha' && /未确认/u.test(notice.text))).toBe(false)

    stopDeferred.resolve(undefined); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha', generation: 2, call: 'ended', text: '通话已结束。',
    }))
  } finally {
    stopDeferred.resolve(undefined); await flush()
    await a.dispose().catch(() => {}); await a.done; await coordinator?.dispose()
  }
})

it('mirrors and bidirectionally controls a chat call from a pet without tearing it down on pet dispose', async () => {
  const f = multiFixture()
  f.alpha.first.appearance = f.alpha.first.pendingAppearance
  f.alpha.first.pendingAppearance = null
  f.alpha.first.renderer.ready = true
  const activityListeners = new Set<() => void>()
  let currentActiveId: string | undefined
  Object.assign(f.alpha.voice, {
    activeSessionId: () => currentActiveId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const coordinator = f.sharedVoice(() => f.alpha.voice, (listener) => {
    activityListeners.add(listener)
    return () => { activityListeners.delete(listener) }
  })
  const a = f.start(f.alpha, 'alpha', coordinator)
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    vi.mocked(f.desktop.command).mockClear()

    Object.assign(f.alpha.callSession, { callOwner: 'chat' })
    currentActiveId = 'main-session-1'
    f.alpha.setCallState({ phase: 'listening', muted: false })
    for (const listener of activityListeners) listener()
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha', generation: 2, call: 'connected',
    }))

    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0, muted: false }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha', generation: 2, call: 'speaking',
    }))

    f.alpha.setCallState({ phase: 'listening', outputLevel: 0, muted: false }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'interrupt' }); await flush()
    expect(f.alpha.callSession.interrupt).toHaveBeenCalledOnce()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha', generation: 2, call: 'connected',
    }))

    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'mute' }); await flush()
    expect(f.alpha.callSession.toggleMute).toHaveBeenCalledOnce()

    // Closing the pet detaches the mirror without tearing down a chat-originated call.
    await a.dispose(); await a.done
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()
  } finally {
    await a.dispose().catch(() => {}); await a.done; await coordinator?.dispose()
  }
})

it('allows hanging up a mirrored chat call explicitly from the pet coordinator', async () => {
  const f = multiFixture()
  f.alpha.first.appearance = f.alpha.first.pendingAppearance
  f.alpha.first.pendingAppearance = null
  f.alpha.first.renderer.ready = true
  const activityListeners = new Set<() => void>()
  let currentActiveId: string | undefined
  Object.assign(f.alpha.voice, {
    activeSessionId: () => currentActiveId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const coordinator = f.sharedVoice(() => f.alpha.voice, (listener) => {
    activityListeners.add(listener)
    return () => { activityListeners.delete(listener) }
  })
  const a = f.start(f.alpha, 'alpha', coordinator)
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    Object.assign(f.alpha.callSession, { callOwner: 'chat' })
    currentActiveId = 'main-session-1'
    f.alpha.setCallState({ phase: 'listening', muted: false })
    for (const listener of activityListeners) listener()
    await flush()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'hangup' }); await flush()
    expect(f.alpha.callSession.stop).toHaveBeenCalledOnce()
  } finally {
    await a.dispose().catch(() => {}); await a.done; await coordinator?.dispose()
  }
})

it('does not mirror or control a skydive call from a pet', async () => {
  const f = multiFixture()
  f.alpha.first.appearance = f.alpha.first.pendingAppearance
  f.alpha.first.pendingAppearance = null
  f.alpha.first.renderer.ready = true
  const activityListeners = new Set<() => void>()
  let currentActiveId: string | undefined
  Object.assign(f.alpha.voice, {
    activeSessionId: () => currentActiveId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const coordinator = f.sharedVoice(() => f.alpha.voice, (listener) => {
    activityListeners.add(listener)
    return () => { activityListeners.delete(listener) }
  })
  const a = f.start(f.alpha, 'alpha', coordinator)
  try {
    await flush()
    f.alpha.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', petId: 'alpha', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    vi.mocked(f.desktop.command).mockClear()

    Object.assign(f.alpha.callSession, { callOwner: 'skydive' })
    currentActiveId = 'main-session-1'
    f.alpha.setCallState({ phase: 'listening', muted: false })
    for (const listener of activityListeners) listener()
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ call: 'connected' }))

    f.alpha.setCallState({ phase: 'speaking', outputLevel: 0.7, muted: false }); await flush()
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha', generation: 2, kind: 'speaking', speaking: true, level: 0.7,
    }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ call: 'speaking' }))

    f.emit({ type: 'call-request', petId: 'alpha', generation: 2, requestId: 'while-busy' }); await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ call: 'failed', text: '其他入口正在通话，请先在那里挂断。' }))
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'mute' }); await flush()
    f.emit({ type: 'call-control', petId: 'alpha', generation: 2, action: 'hangup' }); await flush()
    expect(f.alpha.callSession.start).not.toHaveBeenCalled()
    expect(f.alpha.callSession.toggleMute).not.toHaveBeenCalled()
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()

    // Closing the pet cannot tear down the call owned by Skydive.
    await a.dispose(); await a.done
    expect(f.alpha.callSession.stop).not.toHaveBeenCalled()
  } finally {
    await a.dispose().catch(() => {}); await a.done; await coordinator?.dispose()
  }
})


it('rotates custom startup lines across client lifetimes without writing profile settings', async () => {
  const stored = new Map<string, string>()
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
  } })
  const delivered: string[] = []
  try {
    for (let launch = 0; launch < 2; launch++) {
      const f = fixture()
      f.first.appearance = f.first.pendingAppearance
      f.first.pendingAppearance = null
      f.first.renderer.ready = true
      f.first.profile.startupGreeting = { enabled: true, mode: 'display', lines: ['早呀', '来啦'] }
      const bridge = startPetDesktopBridge({
        petId: 'alpha', ownerToken: 'owner', remote: f.remote, desktop: f.desktop,
        failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败',
        queryBalance: () => Promise.resolve(null), startChat: f.startChat, newSession: f.newSession, onError: f.onError,
      })
      try {
        await flush()
        f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
        f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 }); await flush()
        f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
        f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
        const notice = vi.mocked(f.desktop.notice).mock.calls.find(([notice]) => ['早呀', '来啦'].includes(notice.text))?.[0]
        expect(notice).toBeDefined()
        if (notice) delivered.push(notice.text)
        expect(f.remote.configure).not.toHaveBeenCalled()
      } finally { await bridge.dispose(); await bridge.done }
    }
    expect(new Set(delivered).size).toBe(2)
    expect(stored.get('avenlo.startup-greetings')).toBeTruthy()
    expect(stored.size).toBe(1)
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})


it('expires pending startup greeting actively at the 30 second initialization deadline', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  const onStartupStatus = vi.fn()
  const bridge = startPetDesktopBridge({
    petId: 'alpha', ownerToken: 'owner', remote: f.remote, desktop: f.desktop,
    failureText: '失败', actionFailedText: '失败', sessionFailedText: '失败',
    queryBalance: () => Promise.resolve(null), startChat: f.startChat, newSession: f.newSession, onError: f.onError,
    startupExpressionState: () => 'pending', onStartupStatus,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()
    await vi.advanceTimersByTimeAsync(29_999)
    expect(onStartupStatus).not.toHaveBeenCalledWith('expired')
    await vi.advanceTimersByTimeAsync(1)
    expect(onStartupStatus).toHaveBeenCalledExactlyOnceWith('expired')
    expect(f.desktop.notice).not.toHaveBeenCalled()
  } finally { await bridge.dispose(); await bridge.done; vi.useRealTimers() }
})

it('does not let whisper null snapshots or whisper cancellation abort an active startup greeting', async () => {
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  f.first.profile.voiceBroadcast = true
  f.first.profile.startupGreeting = { enabled: true, mode: 'speak' }
  let pushWhisper: ((value: null) => void) | undefined
  let sessionId = 'session-a' as SessionId
  const sessionListeners = new Set<() => void>()
  Object.assign(f.remote, {
    watchWhisper: async function* (signal: AbortSignal) {
      while (!signal.aborted) {
        yield null
        await new Promise<void>((resolve) => {
          pushWhisper = () => { resolve() }
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    },
    requestWhisper: vi.fn(async (_session: SessionId, requestId: string) => ({ queued: true as const, requestId })),
    cancelWhisper: vi.fn(async () => true),
  })
  const speechFinish = deferred<undefined>()
  let capturedStartupSignal: AbortSignal | undefined
  const speech = vi.fn<NonNullable<bridgeModule.PetBridgeOptions['speech']>>(async (_text, signal, onPlaybackStart, _onLevel, source) => {
    if (source === 'startup-greeting') capturedStartupSignal = signal
    onPlaybackStart?.()
    await speechFinish.promise
  })
  const onStartupStatus = vi.fn()
  const bridge = startPetDesktopBridge({
    petId: 'alpha',
    ownerToken: 'owner',
    remote: f.remote,
    desktop: f.desktop,
    currentSession: () => sessionId,
    watchSession: (listener) => {
      sessionListeners.add(listener)
      return () => { sessionListeners.delete(listener) }
    },
    failureText: '失败',
    actionFailedText: '失败',
    sessionFailedText: '失败',
    queryBalance: async () => null,
    startChat: f.startChat,
    newSession: f.newSession,
    speech,
    onStartupStatus,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 }); await flush()
    f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()

    expect(speech).toHaveBeenCalledOnce()
    expect(capturedStartupSignal?.aborted).toBe(false)

    // Subsequent null snapshots from watchWhisper and session changes must not abort startup speech.
    pushWhisper?.(null)
    await flush()
    sessionId = 'session-b' as SessionId
    for (const listener of sessionListeners) listener()
    await flush()

    expect(capturedStartupSignal?.aborted).toBe(false)
    expect(onStartupStatus).not.toHaveBeenCalledWith('cancelled')

    speechFinish.resolve(undefined)
    await flush()
    expect(onStartupStatus).toHaveBeenLastCalledWith('completed')
  } finally {
    speechFinish.resolve(undefined)
    await bridge.dispose()
    await bridge.done
  }
})

it('routes pet chat directly to primary Session with watchChatReplies TTS, starts calls silently without openSession, and handles global-voice-toggle', async () => {
  const f = fixture()
  let replyWake: (() => void) | undefined
  const replyQueue: Array<{ requestId: string; sessionId: string; turn: number; text: string; expiresAt: number }> = []
  const sendInput = vi.fn(async (_sid: SessionId, _text: string, requestId: string) => ({ queued: true as const, requestId }))
  const sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: 'tactile-only' }))
  f.remote.sendInput = sendInput
  f.remote.sendEphemeralChat = sendEphemeralChat
  f.remote.watchChatReplies = async function* (signal: AbortSignal) {
    const wake = () => replyWake?.()
    signal.addEventListener('abort', wake)
    try {
      while (!signal.aborted) {
        const next = replyQueue.shift()
        if (next) yield next
        else await new Promise<void>((resolve) => { replyWake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', wake)
    }
  }
  Object.assign(f.callSession, { callOwner: 'pet' })
  const setPushToTalk = vi.fn(async (active: boolean) => {
    f.setCallState({ phase: active ? 'listening' : 'muted' })
  })
  const voiceControl: PetVoiceControl = { ...f.voice, setPushToTalk }
  const speechDone = deferred<undefined>()
  const speech = vi.fn(async (_text: string, signal: AbortSignal, onPlaybackStart?: () => void) => {
    onPlaybackStart?.()
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
      void speechDone.promise.then(() => { resolve() })
    })
  })
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => voiceControl,
    speech,
    proactiveVoiceEnabled: () => true,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // Unified pet chat routes straight to sendInput without openSession, surfaces watchChatReplies with 3 actions & TTS
    f.emit({ type: 'input-request', attemptId: 'att-e1', generation: 2, text: '陪我聊两句', requestId: 'eph-req-1' })
    await flush()
    expect(sendInput).toHaveBeenCalledWith('call-session', '陪我聊两句', 'eph-req-1', expect.any(AbortSignal))
    expect(sendEphemeralChat).not.toHaveBeenCalled()
    expect(f.startChat).not.toHaveBeenCalled()
    expect(f.openSession).not.toHaveBeenCalled()
    replyQueue.push({
      requestId: 'eph-req-1',
      sessionId: 'call-session',
      turn: 1,
      text: '我就在桌边陪着你呢~',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      generation: 2,
      text: '我就在桌边陪着你呢~',
      priority: 'interactive',
      actions: [
        expect.objectContaining({ id: 'voice-reply', primary: true }),
        expect.objectContaining({ id: 'quick-chat' }),
        expect.objectContaining({ id: 'open-session' }),
      ],
    }))
    expect(speech).toHaveBeenCalledWith(
      '我就在桌边陪着你呢~',
      expect.any(AbortSignal),
      expect.any(Function),
      expect.any(Function),
      'chat-reply',
      undefined,
    )
    const speakingCall = vi.mocked(f.desktop.command).mock.calls.findLast(([cmd]) => cmd.kind === 'speaking' && cmd.speaking)
    expect(speakingCall?.[0]).not.toHaveProperty('caption')

    // Global voice toggle interrupts speech immediately and toggles push-to-talk with a resolved session
    const activeSpeechSignal = speech.mock.calls[0]?.[1]
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(activeSpeechSignal?.aborted).toBe(true)
    expect(setPushToTalk).toHaveBeenNthCalledWith(1, true, 'call-session', { pet: true })

    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(setPushToTalk).toHaveBeenNthCalledWith(2, false, 'call-session', { pet: true })

    // start-call bubble action initiates voice call silently without opening main chat window
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'start-call' }); await flush()
    expect(f.callSession.start).toHaveBeenCalledOnce()
    expect(f.openSession).not.toHaveBeenCalled()
  } finally {
    speechDone.resolve(undefined)
    await bridge.dispose()
    await bridge.done
  }
})

it('reuses currentSession for start-call without newSession and reports failure when setPushToTalk returns false', async () => {
  const f = fixture()
  const setPushToTalk = vi.fn(async () => false)
  const voiceControl = { ...f.voice, setPushToTalk }
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '请先选择一个对话。',
    queryBalance: vi.fn(async () => null),
    startChat: f.startChat,
    newSession: f.newSession,
    currentSession: () => 'existing-session' as never,
    openSession: f.openSession,
    voice: () => voiceControl,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // Rejected PTT reports failure notice and does not emit fake listening bubble
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply' }); await flush()
    expect(setPushToTalk).toHaveBeenCalledWith(true, 'existing-session', { pet: true })
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      generation: 2,
      text: '请先选择一个对话。',
      call: 'failed',
    }))
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({
      text: '正在听你说，再点一次发送…',
    }))

    // start-call reuses currentSession instead of spawning a blank session
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'start-call' }); await flush()
    expect(f.voice.sessionOf).toHaveBeenCalledWith('existing-session')
    expect(f.newSession).not.toHaveBeenCalled()
    expect(f.callSession.start).toHaveBeenCalledOnce()
    expect(f.openSession).not.toHaveBeenCalled()
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('routes voice-reply and global hotkey through zero-call local recording -> ASR -> unified sendInput + watchChatReplies when recordSpeech & transcribeSpeech are provided', async () => {
  const f = fixture()
  const stop = vi.fn(async () => Buffer.alloc(640).toString('base64'))
  const cancel = vi.fn()
  const recordSpeech = vi.fn(async () => ({ stop, cancel }))
  const transcribeSpeech = vi.fn(async () => '今天工作辛苦啦')
  let voiceReqId = ''
  const sendInput = vi.fn(async (_sid: SessionId, _text: string, requestId: string) => {
    voiceReqId = requestId
    return { queued: true as const, requestId }
  })
  let replyWake: (() => void) | undefined
  const replyQueue: Array<{ requestId: string; sessionId: string; turn: number; text: string; expiresAt: number }> = []
  const speech = vi.fn(async (_text: string, _sig: AbortSignal, onStart?: () => void) => { onStart?.() })
  f.remote.transcribeSpeech = transcribeSpeech
  f.remote.sendInput = sendInput
  f.remote.watchChatReplies = async function* (signal: AbortSignal) {
    const wake = () => replyWake?.()
    signal.addEventListener('abort', wake)
    try {
      while (!signal.aborted) {
        const next = replyQueue.shift()
        if (next) yield next
        else await new Promise<void>((resolve) => { replyWake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', wake)
    }
  }

  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => f.voice,
    recordSpeech,
    speech,
    proactiveVoiceEnabled: () => true,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // 1. Short click voice-reply shows explicit send/cancel buttons & starts local recording immediately (NO voice call, NO newSession)
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply' }); await flush()
    expect(recordSpeech).toHaveBeenCalledTimes(1)
    expect(f.voice.sessionOf).not.toHaveBeenCalled()
    expect(f.newSession).not.toHaveBeenCalled()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      generation: 2,
      text: '正在听你说，再点一次发送…',
      priority: 'interactive',
      actions: [
        expect.objectContaining({ id: 'voice-reply-send', primary: true }),
        expect.objectContaining({ id: 'voice-reply-cancel' }),
      ],
    }))

    // 2. Clicking 'say finished, send' stops mic, transcribes, sends directly to sendInput, and surfaces watchChatReplies + TTS
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply-send' }); await flush()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(transcribeSpeech).toHaveBeenCalledTimes(1)
    expect(sendInput).toHaveBeenCalledWith('call-session', '今天工作辛苦啦', expect.any(String), expect.any(AbortSignal))
    replyQueue.push({
      requestId: voiceReqId,
      sessionId: 'call-session',
      turn: 1,
      text: '那早点休息，明天继续呀',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await flush()
    expect(speech).toHaveBeenCalledWith('那早点休息，明天继续呀', expect.any(AbortSignal), expect.any(Function), expect.any(Function), 'chat-reply', undefined)
    expect(f.voice.sessionOf).not.toHaveBeenCalled()
    expect(f.startChat).not.toHaveBeenCalled()

    // 3. Global hotkey starts recording and clicking 'voice-reply-cancel' aborts hardware without transcribing
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(recordSpeech).toHaveBeenCalledTimes(2)
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'voice-reply-cancel' }); await flush()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(transcribeSpeech).toHaveBeenCalledTimes(1)
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('separates ptt-voice hold notice from toggle notice, guards startup races, converges voice turn cancellation, and resets LiveVoice fallback on idle', async () => {
  // Part A: ptt-voice hold copy, async startup race (2nd/3rd Alt+Space), and in-flight ASR/LLM cancellation
  const f = fixture()
  const firstStart = deferred<{ stop(): Promise<string>; cancel(): void }>()
  const secondStart = deferred<{ stop(): Promise<string>; cancel(): void }>()
  const thirdStart = deferred<{ stop(): Promise<string>; cancel(): void }>()
  const rec1Cancel = vi.fn()
  const rec2Stop = vi.fn(async () => Buffer.alloc(640).toString('base64'))
  const rec2Cancel = vi.fn()
  const rec3Stop = vi.fn(async () => Buffer.alloc(640).toString('base64'))
  const rec3Cancel = vi.fn()
  const starts = [firstStart.promise, secondStart.promise, thirdStart.promise]
  const recordSpeech = vi.fn((_opts?: { maxDurationMs?: number; signal?: AbortSignal; onAutoStop?: () => void }) => starts.shift()!)
  const asrSignals: AbortSignal[] = []
  const inputSignals: AbortSignal[] = []
  const asrGate = deferred<string>()
  const sendInputGate = deferred<{ queued: true; requestId: string }>()
  f.remote.transcribeSpeech = vi.fn((_audio: string, signal: AbortSignal) => {
    asrSignals.push(signal)
    return asrGate.promise
  })
  f.remote.sendInput = vi.fn((_sid: SessionId, _text: string, _reqId: string, signal: AbortSignal) => {
    inputSignals.push(signal)
    return sendInputGate.promise
  })

  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => f.voice,
    recordSpeech,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // Press 1 -> pending recordSpeech #1 with AbortSignal; Press 2 cancels start & clears bubble;
    // Press 3 blocked while #1 is still unwinding.
    const p1 = new Promise<void>((resolve) => {
      f.emit({ type: 'global-voice-toggle', generation: 2 })
      resolve()
    })
    await p1
    const firstSignal = recordSpeech.mock.calls[0]?.[0]?.signal
    expect(firstSignal).toBeInstanceOf(AbortSignal)
    expect(firstSignal?.aborted).toBe(false)

    f.emit({ type: 'global-voice-toggle', generation: 2 })
    expect(firstSignal?.aborted).toBe(true)
    expect(f.desktop.notice).toHaveBeenLastCalledWith({ generation: 2, text: '' })

    // Press 3 while #1 is still unwinding is blocked (does NOT start a second overlapping recordSpeech).
    f.emit({ type: 'global-voice-toggle', generation: 2 })
    await flush()
    expect(recordSpeech).toHaveBeenCalledTimes(1)

    // Stale #1 resolves late -> immediately cancelled, and once #1 finished unwinding Press 4 starts #2!
    firstStart.resolve({ stop: vi.fn(async () => ''), cancel: rec1Cancel })
    await flush()
    expect(rec1Cancel).toHaveBeenCalledOnce()
    f.emit({ type: 'global-voice-toggle', generation: 2 })
    await flush()
    expect(recordSpeech).toHaveBeenCalledTimes(2)

    // Active #2 resolves -> toggle notice shown with send + cancel
    secondStart.resolve({ stop: rec2Stop, cancel: rec2Cancel })
    await flush()
    expect(f.desktop.notice).toHaveBeenLastCalledWith(expect.objectContaining({
      generation: 2,
      text: '正在听你说，再按一次快捷键发送…',
      actions: [
        expect.objectContaining({ id: 'voice-reply-send', primary: true }),
        expect.objectContaining({ id: 'voice-reply-cancel' }),
      ],
    }))

    // 4th press sends #2 -> enters ASR; sleep-state(true) aborts ASR signal and clears bubble
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(asrSignals).toHaveLength(1)
    expect(asrSignals[0]?.aborted).toBe(false)
    f.emit({ type: 'sleep-state', generation: 2, sleeping: true }); await flush()
    expect(asrSignals[0]?.aborted).toBe(true)
    expect(f.desktop.notice).toHaveBeenLastCalledWith({ generation: 2, text: '' })
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false }); await flush()

    // Hold mode ptt-voice -> hold notice text + cancel chip only, release sends ASR -> LLM; hide-request aborts in-flight LLM
    f.emit({ type: 'ptt-voice', generation: 2, active: true })
    thirdStart.resolve({ stop: rec3Stop, cancel: rec3Cancel })
    await flush()
    expect(f.desktop.notice).toHaveBeenLastCalledWith(expect.objectContaining({
      generation: 2,
      text: '正在听你说，松开即发送…',
      actions: [expect.objectContaining({ id: 'voice-reply-cancel' })],
    }))
    f.remote.transcribeSpeech = vi.fn(async (_audio: string, signal: AbortSignal) => {
      asrSignals.push(signal)
      return '请回答'
    })
    f.emit({ type: 'ptt-voice', generation: 2, active: false }); await flush()
    expect(inputSignals).toHaveLength(1)
    expect(inputSignals[0]?.aborted).toBe(false)
    f.emit({ type: 'hide-request', generation: 2 }); await flush()
    expect(inputSignals[0]?.aborted).toBe(true)
  } finally {
    await bridge.dispose()
    await bridge.done
  }

  // Part B: LiveVoice fallback fails safely if session remains idle, and resets pttToggleActive when session drops to idle
  const f2 = fixture()
  let shouldStayIdle = true
  const setPushToTalk = vi.fn(async (active: boolean) => {
    if (!shouldStayIdle) f2.setCallState({ phase: active ? 'listening' : 'muted' })
  })
  const bridge2 = startPetDesktopBridge({
    remote: f2.remote,
    desktop: f2.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f2.startChat,
    newSession: f2.newSession,
    openSession: f2.openSession,
    voice: () => ({ ...f2.voice, setPushToTalk }),
    onError: f2.onError,
  })
  try {
    await flush()
    f2.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f2.emit({ type: 'ready', generation: 2 }); await flush()
    f2.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f2.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // First toggle stays idle -> emits failed notice and keeps toggle inactive
    f2.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(f2.desktop.notice).toHaveBeenLastCalledWith(expect.objectContaining({ call: 'failed' }))

    // Next toggle activates listening; later external idle reset flips pttToggleActive back to false
    shouldStayIdle = false
    f2.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(setPushToTalk).toHaveBeenLastCalledWith(true, 'call-session', { pet: true })
    f2.setCallState({ phase: 'idle' })
    await flush()
    f2.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(setPushToTalk).toHaveBeenLastCalledWith(true, 'call-session', { pet: true })
  } finally {
    await bridge2.dispose()
    await bridge2.done
  }
})

it('sanitizes multiline notices safely, suppresses global-voice-toggle when hidden/sleeping/silent/panic, and ignores stale-session chat replies', async () => {
  // 1. sanitizeNoticeText preserves valid newlines/tabs, strips disallowed control chars, and avoids splitting surrogates
  expect(sanitizeNoticeText('  \u0000第一行\n\t第二行\u0007  ')).toBe('第一行\n\t第二行')
  const emojiOver = 'a'.repeat(255) + '😀tail'
  const truncated = sanitizeNoticeText(emojiOver, 256)
  expect(truncated).toBe('a'.repeat(255))
  expect(truncated.length).toBeLessThanOrEqual(256)

  const f = fixture()
  let silent = false
  let activeSession: SessionId = 'sess-active' as SessionId
  const recordSpeech = vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() }))
  let replyWake: (() => void) | undefined
  const replyQueue: Array<{ requestId: string; text: string; expiresAt: number; turn: number; sessionId: string }> = []
  f.remote.transcribeSpeech = vi.fn(async () => 'hi')
  f.remote.sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: 'ok' }))
  f.remote.watchChatReplies = async function* (signal: AbortSignal) {
    const wake = () => replyWake?.()
    signal.addEventListener('abort', wake)
    try {
      while (!signal.aborted) {
        const next = replyQueue.shift()
        if (next) yield next
        else await new Promise<void>((resolve) => { replyWake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', wake)
    }
  }

  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f.startChat,
    newSession: f.newSession,
    currentSession: () => activeSession,
    openSession: f.openSession,
    isSilent: () => silent,
    recordSpeech,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // 2. global-voice-toggle ignored when silent, sleeping, hidden, or panicHidden
    silent = true
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    silent = false
    f.emit({ type: 'sleep-state', generation: 2, sleeping: true }); await flush()
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false }); await flush()
    f.emit({ type: 'visibility-state', generation: 2, visible: false }); await flush()
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    f.emit({ type: 'visibility-state', generation: 2, visible: true }); await flush()
    bridge.setPanicHidden?.(true)
    f.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(recordSpeech).not.toHaveBeenCalled()
    bridge.setPanicHidden?.(false)

    // 3. watchChatReplies ignores reply for another session and renders matching session multiline reply cleanly
    replyQueue.push(
      { requestId: 'r-other', text: '不该显示', expiresAt: Date.now() + 10_000, turn: 1, sessionId: 'sess-other' },
      { requestId: 'r-match', text: '第一句\n\u0001第二句', expiresAt: Date.now() + 10_000, turn: 2, sessionId: 'sess-active' },
    )
    replyWake?.()
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '不该显示' }))
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      generation: 2,
      text: '第一句\n第二句',
      sessionId: 'sess-active',
    }))

    // 4. Dock spark-chat action sends synthetic ephemeral opener without showing internal prompt instructions
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'spark-chat' })
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ generation: 2, text: '我想想跟你说什么好…' }))
    expect(f.remote.sendEphemeralChat).toHaveBeenCalledWith(
      expect.objectContaining({ synthetic: true, displayUserText: '（轻轻戳了戳小鱼，想聊一句）' }),
      expect.any(AbortSignal),
    )

    // 5. Gesture interaction triggers silent-on-error tactile AI follow-up without overwriting local bubble on error
    f.remote.recordGesture = vi.fn(async () => true)
    const chatMock = vi.mocked(f.remote.sendEphemeralChat)
    chatMock.mockResolvedValueOnce({ ok: false, error: '不应打断局部互动的内部错误' })
    f.emit({ type: 'gesture', generation: 2, kind: 'petting', gestureId: 7 })
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '不应打断局部互动的内部错误' }))
    activeSession = 'sess-active' as SessionId

    // 6. Regular user input goes straight to sendInput while tactile interactions continue using synthetic sendEphemeralChat
    vi.mocked(f.remote.sendInput).mockClear()
    f.emit({ type: 'input-request', generation: 2, requestId: 'req-direct-chat', attemptId: 'att-direct-chat', text: '把买牛奶加到待办里' })
    await flush()
    expect(f.remote.sendInput).toHaveBeenCalledWith('sess-active', '把买牛奶加到待办里', 'req-direct-chat', expect.any(AbortSignal))
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('preserves manual bubble sleep across setSoftSleep(false) until explicit wake and honors voice-activity call guard', async () => {
  const f = fixture()
  f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
  const voiceActivityListeners = new Set<() => void>()
  let voiceActivity = { idle: true, muted: false, stopState: 'clear' as const }
  const sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: 'hi' }))
  f.remote.sendEphemeralChat = sendEphemeralChat
  f.remote.recordSleep = vi.fn(async () => true)
  const onSoftSleepWake = vi.fn()
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: vi.fn(async () => 's' as SessionId),
    newSession: vi.fn(async () => 's' as SessionId),
    currentSession: () => 's' as SessionId,
    voice: () => ({
      activity: voiceActivity,
      subscribeActivity: (cb) => { voiceActivityListeners.add(cb); return () => { voiceActivityListeners.delete(cb) } },
      sessionOf: vi.fn() as never,
    }),
    onSoftSleepWake,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'v', digest: 'd' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // Manual sleep via bubble action cannot be overwritten by setSoftSleep(false)
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'sleep' }); await flush()
    expect(bridge.isManualSleeping?.()).toBe(true)
    expect(f.desktop.command).toHaveBeenCalledWith({ kind: 'soft-sleep', generation: 2, sleeping: true })
    vi.mocked(f.desktop.command).mockClear()
    bridge.setSoftSleep?.(false)
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'soft-sleep', sleeping: false }))

    // Explicit sleep-state wake clears manualBubbleSleep
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false }); await flush()
    expect(bridge.isManualSleeping?.()).toBe(false)
    expect(onSoftSleepWake).toHaveBeenCalledTimes(1)

    // Non-idle external voice activity blocks idle soft-sleep eligibility and spark-chat
    voiceActivity = { idle: false, muted: false, stopState: 'clear' }
    expect(bridge.isIdleEligible?.(Date.now() + 20 * 60_000)).toBe(false)
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'spark-chat' }); await flush()
    expect(sendEphemeralChat).not.toHaveBeenCalled()
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('completes delegated newSession() turn when currentSession() switches asynchronously and avoids double feeding on drink fallback', async () => {
  const f = fixture()
  f.first.renderer.ready = true
  f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
  f.remote.catalog = vi.fn(async () => ({
    id: 'fish',
    version: '1',
    revision: 1,
    actions: [
      { name: 'idle', role: 'idle' as const, pool: 'idle' as const },
      { name: 'baifan', role: 'action' as const, pool: 'baifan' as const },
    ],
    scheduler: { top: { idle: 60, turn: 10, move: 10 }, categories: {} },
  }))
  f.first.appearance = {
    id: 'fish',
    version: '1',
    revision: 1,
    actions: [
      { name: 'idle', role: 'idle', pool: 'idle' },
      { name: 'baifan', role: 'action', pool: 'baifan' },
    ],
  }
  f.first.pendingAppearance = null

  let activeSession: SessionId | undefined
  const sessionListeners = new Set<() => void>()
  const sendInput = vi.fn(async (sid: SessionId, _text: string, reqId: string) => {
    activeSession = sid
    for (const listener of sessionListeners) listener()
    return { queued: true as const, requestId: reqId }
  })
  const sendEphemeralChat = vi.fn(async () => ({
    ok: true,
    reply: '已经帮你切进新对话开始跑啦～',
    delegatedToSession: true,
    delegatedPrompt: '帮我查天气',
  }))
  const recordFeeding = vi.fn(async () => true)
  const recordFeedingTreat = vi.fn(async () => true)
  const play = vi.fn(async () => ({
    sessionId: 's' as SessionId,
    petId: 'avenlo-pet' as never,
    playbackId: 'pb-drink-fallback' as never,
    commandId: 'cmd-drink-fallback' as never,
    appearanceRevision: 1,
    rendererGeneration: 2,
    name: 'baifan',
    status: 'accepted' as const,
    createdAt: 1,
    updatedAt: 1,
    rendererTerminalReported: false,
  }))
  f.remote.sendInput = sendInput
  f.remote.sendEphemeralChat = sendEphemeralChat
  f.remote.recordFeeding = recordFeeding
  f.remote.recordFeedingTreat = recordFeedingTreat
  f.remote.play = play

  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: vi.fn(async () => 's-new' as SessionId),
    newSession: vi.fn(async () => 's-new' as SessionId),
    currentSession: () => activeSession,
    watchSession: (listener) => {
      sessionListeners.add(listener)
      return () => { sessionListeners.delete(listener) }
    },
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'v', digest: 'd' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()

    // 1. Async currentSession() update after newSession() resolves must NOT abort direct sendInput delivery
    f.emit({ type: 'input-request', generation: 2, requestId: 'req-deleg', attemptId: 'att-deleg', text: '帮我查天气' })
    await vi.waitFor(() => {
      expect(sendInput).toHaveBeenCalledWith('s-new', '帮我查天气', 'req-deleg', expect.any(AbortSignal))
      expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
        generation: 2,
        chat: 'sent',
        requestId: 'req-deleg',
        attemptId: 'att-deleg',
        sessionId: 's-new',
      }))
    })
    expect(sendEphemeralChat).not.toHaveBeenCalled()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ text: '已切换对话，未发出。' }))

    // 2. Drink action falling back to baifan plays clip without arming duplicate clip-receipt recordFeeding
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'drink' })
    await flush()
    f.emit({
      type: 'receipt',
      generation: 2,
      report: {
        sessionId: 's-new' as SessionId,
        petId: 'avenlo-pet' as never,
        playbackId: 'pb-drink-fallback' as never,
        commandId: 'cmd-drink-fallback' as never,
        appearanceRevision: 1,
        rendererGeneration: 2,
        status: 'ended',
      },
    })
    await flush()
    expect(play).toHaveBeenCalledWith('baifan', 1, expect.any(AbortSignal))
    expect(recordFeedingTreat).toHaveBeenCalledTimes(1)
    expect(recordFeedingTreat).toHaveBeenCalledWith('s-new', 'drink', expect.any(AbortSignal))
    expect(recordFeeding).not.toHaveBeenCalled()
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('stops active local TTS when pet hides and suppresses chat-reply watch bubbles during active voice call or PTT', async () => {
  const f = fixture()
  f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
  const replyQueue: Array<{ requestId: string; sessionId: string; turn: number; text: string; expiresAt: number }> = []
  let replyWake: (() => void) | undefined
  let callIdle = true
  const speechDone = Promise.withResolvers<undefined>()
  const speech = vi.fn(async (_text: string, signal: AbortSignal, onStart?: () => void) => {
    onStart?.()
    await new Promise<void>((resolve) => {
      if (signal.aborted) { resolve(); return }
      signal.addEventListener('abort', () => { resolve() }, { once: true })
      void speechDone.promise.then(resolve)
    })
  })
  const cancelRec = vi.fn()
  const recordSpeech = vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: cancelRec }))
  f.remote.transcribeSpeech = vi.fn(async () => 'hi')
  f.remote.watchChatReplies = async function* (signal) {
    while (!signal.aborted) {
      while (replyQueue.length > 0) yield replyQueue.shift()!
      await new Promise<void>((resolve) => {
        replyWake = resolve
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: vi.fn(async () => 's-voice' as SessionId),
    newSession: vi.fn(async () => 's-voice' as SessionId),
    currentSession: () => 's-voice' as SessionId,
    speech,
    recordSpeech,
    proactiveVoiceEnabled: () => true,
    voice: () => ({
      ...f.voice,
      activity: { idle: callIdle, muted: false, stopState: 'clear' },
    }),
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'v', digest: 'd' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
    f.emit({ type: 'visibility-state', generation: 2, visible: true }); await flush()
    f.emit({ type: 'sleep-state', generation: 2, sleeping: false }); await flush()

    // 1. chat-reply while voice call is active MUST be suppressed (no bubble, no TTS)
    callIdle = false
    replyQueue.push({
      requestId: 'req-during-call',
      sessionId: 's-voice',
      turn: 1,
      text: '通话中不应冒泡',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ noticeId: 'chat-reply-req-during-call' }))
    expect(speech).not.toHaveBeenCalled()

    // 2. chat-reply while ephemeral PTT recording is active MUST also be suppressed
    callIdle = true
    f.emit({ type: 'global-voice-toggle', generation: 2 })
    await flush()
    expect(recordSpeech).toHaveBeenCalledTimes(1)
    replyQueue.push({
      requestId: 'req-during-ptt',
      sessionId: 's-voice',
      turn: 2,
      text: '按住说话时不应冒泡',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ noticeId: 'chat-reply-req-during-ptt' }))
    expect(speech).not.toHaveBeenCalled()
    f.emit({ type: 'visibility-state', generation: 2, visible: false })
    await flush()
    expect(cancelRec).toHaveBeenCalledTimes(1)
    f.emit({ type: 'visibility-state', generation: 2, visible: true })
    await flush()

    // 3. Once voice call and PTT are idle, chat-reply starts local TTS; hiding the pet aborts it immediately
    replyQueue.push({
      requestId: 'req-visible-tts',
      sessionId: 's-voice',
      turn: 3,
      text: '正在播报这段内容',
      expiresAt: Date.now() + 15_000,
    })
    replyWake?.()
    await flush()
    expect(speech).toHaveBeenCalledOnce()
    const activeSignal = speech.mock.calls[0]?.[1]
    expect(activeSignal?.aborted).toBe(false)

    f.emit({ type: 'visibility-state', generation: 2, visible: false })
    await flush()
    expect(activeSignal?.aborted).toBe(true)
  } finally {
    speechDone.resolve(undefined)
    await bridge.dispose()
    await bridge.done
  }
})

it('forwards dismiss bubble-action on proactive-* notices to remote.recordNoticeFeedback and ignores non-proactive or RPC errors safely', async () => {
  const f = fixture()
  f.first.profile.startupGreeting = { enabled: false, mode: 'off' }
  const recordNoticeFeedback = vi.fn<NonNullable<PetBridgeRemote['recordNoticeFeedback']>>(async () => ({
    ok: true,
    kind: 'ambient-checkin',
    cooldownMultiplier: 1.5,
    consecutiveNegative: 1,
  }))
  f.remote.recordNoticeFeedback = recordNoticeFeedback
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: vi.fn(async () => 's-dismiss' as SessionId),
    newSession: vi.fn(async () => 's-dismiss' as SessionId),
    currentSession: () => 's-dismiss' as SessionId,
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'v', digest: 'd' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // 1. Non-proactive dismiss events MUST NOT invoke recordNoticeFeedback
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'dismiss', noticeId: 'explain-abc' })
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'dismiss', noticeId: 'desktop-watch-123' })
    f.emit({ type: 'bubble-action', generation: 2, actionId: 'dismiss' })
    await flush()
    expect(recordNoticeFeedback).not.toHaveBeenCalled()

    // 2. Dismissing a proactive-* notice forwards outcome: 'dismissed' + noticeId
    f.emit({
      type: 'bubble-action',
      generation: 2,
      actionId: 'dismiss',
      noticeId: 'proactive-tierb-ambient-checkin-550e8400-e29b-41d4-a716-446655440000',
    })
    await vi.waitFor(() => {
      expect(recordNoticeFeedback).toHaveBeenCalledTimes(1)
      expect(recordNoticeFeedback).toHaveBeenCalledWith(
        {
          outcome: 'dismissed',
          noticeId: 'proactive-tierb-ambient-checkin-550e8400-e29b-41d4-a716-446655440000',
        },
        expect.any(AbortSignal),
      )
    })

    // 3. Transient RPC failure on recordNoticeFeedback never trips onError or fails the bridge
    recordNoticeFeedback.mockRejectedValueOnce(new Error('host disconnected'))
    f.emit({
      type: 'bubble-action',
      generation: 2,
      actionId: 'dismiss',
      noticeId: 'proactive-neglected-3h-550e8400-e29b-41d4-a716-446655440001',
    })
    await flush()
    expect(recordNoticeFeedback).toHaveBeenCalledTimes(2)
    expect(f.onError).not.toHaveBeenCalled()
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('transitions stop fence to timed-out after 3s so a subsequent join retries stop and recovers', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture()
    const onRecovered = vi.fn()
    let stopCalls = 0
    let retryCalls = 0
    const stopFence = {
      state: 'clear' as const,
      stop: async () => {
        stopCalls += 1
        await new Promise<void>(() => {})
      },
      retry: async () => {
        retryCalls += 1
        f.setCallState({ phase: 'idle' })
      },
    }
    Object.assign(f.voice, { activeSessionId: () => 'call-session', stopFence })
    const coordinator = bridgeModule.createPetVoiceCoordinator({
      desktop: f.desktop,
      newSession: f.newSession,
      currentSession: () => SessionId('call-session'),
      voice: () => f.voice,
      sessionFailedText: 'session failed',
      onError: f.onError,
      onRecovered,
    })
    const p = coordinator.participant('alpha')
    await p.join(1)
    await flush()
    const hangup = p.control(1, 'hangup')
    await vi.advanceTimersByTimeAsync(3000)
    await hangup
    expect(stopCalls).toBe(1)
    expect(retryCalls).toBe(0)

    vi.mocked(f.desktop.notice).mockClear()
    await p.join(1)
    expect(retryCalls).toBe(1)
    expect(onRecovered).toHaveBeenCalledOnce()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha',
      call: 'failed',
      text: '上次通话已停止，请重新发起。',
    }))

    vi.mocked(f.desktop.notice).mockClear()
    await p.join(2)
    expect(retryCalls).toBe(1)
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'alpha',
      call: 'connected',
    }))
    const disposing = coordinator.dispose()
    await vi.advanceTimersByTimeAsync(3000)
    await disposing
  } finally {
    vi.useRealTimers()
  }
})

it('disposes legacy single-pet calls on close/hide/disable while keeping mirrored chat calls alive', async () => {
  const f = fixture()
  const activityListeners = new Set<() => void>()
  let activeId: string | undefined
  Object.assign(f.voice, {
    activeSessionId: () => activeId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '失败',
    actionFailedText: '失败',
    sessionFailedText: '失败',
    queryBalance: async () => null,
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => f.voice,
    watchActivity: (listener) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    // Pet-originated call stops on hide-request.
    Object.assign(f.callSession, { callOwner: 'pet', petCallId: undefined })
    f.emit({ type: 'call-request', generation: 2, requestId: 'legacy-pet-1' }); await flush()
    expect(f.callSession.start).toHaveBeenCalledOnce()
    f.emit({ type: 'hide-request', generation: 2 }); await flush()
    expect(f.callSession.stop).toHaveBeenCalledOnce()

    // Pet-originated call stops on closed.
    vi.mocked(f.callSession.stop).mockClear()
    f.setCallState({ phase: 'idle' })
    f.emit({ type: 'call-request', generation: 2, requestId: 'legacy-pet-2' }); await flush()
    f.emit({ type: 'closed', generation: 2 }); await flush()
    expect(f.callSession.stop).toHaveBeenCalledOnce()

    // Mirrored chat call stays alive on hide-request/closed.
    vi.mocked(f.callSession.stop).mockClear()
    Object.assign(f.callSession, { callOwner: 'chat' })
    activeId = 'chat-session-1'
    f.setCallState({ phase: 'listening', muted: false })
    for (const listener of activityListeners) listener()
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ generation: 2, call: 'connected' }))
    f.emit({ type: 'closed', generation: 2 }); await flush()
    expect(f.callSession.stop).not.toHaveBeenCalled()
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('suppresses automatic whispers while a voice call is active', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture()
    f.first.appearance = f.first.pendingAppearance
    f.first.pendingAppearance = null
    f.first.renderer.ready = true
    f.first.profile.automaticWhisper = { enabled: true, minMinutes: 2, maxMinutes: 3 }
    const requestAutomaticWhisper = vi.fn(async (_sid: string, requestId: string) => ({ queued: true as const, requestId }))
    Object.assign(f.remote, { requestAutomaticWhisper })
    const activityListeners = new Set<() => void>()
    Object.assign(f.voice, {
      activity: { idle: false, muted: false, stopState: 'clear' },
      subscribeActivity: (listener: () => void) => {
        activityListeners.add(listener)
        return () => { activityListeners.delete(listener) }
      },
    })
    const bridge = startPetDesktopBridge({
      petId: 'alpha',
      ownerToken: 'owner',
      remote: f.remote,
      desktop: f.desktop,
      failureText: '失败',
      actionFailedText: '失败',
      sessionFailedText: '失败',
      queryBalance: async () => null,
      startChat: f.startChat,
      newSession: f.newSession,
      currentSession: () => SessionId('call-session'),
      voice: () => f.voice,
      watchActivity: (listener) => {
        activityListeners.add(listener)
        return () => { activityListeners.delete(listener) }
      },
      onError: f.onError,
    })
    try {
      await flush()
      f.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
      f.emit({ type: 'ready', petId: 'alpha', ownerToken: 'owner', generation: 2 }); await flush()
      f.emit({ type: 'prepared', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true })
      await flush()
      f.emit({ type: 'activated', petId: 'alpha', ownerToken: 'owner', generation: 2, requestId: 'resume:1', appearanceRevision: 1 })
      await flush()

      await vi.advanceTimersByTimeAsync(200_000)
      expect(requestAutomaticWhisper).not.toHaveBeenCalled()
    } finally {
      await bridge.dispose()
      await bridge.done
    }
  } finally {
    vi.useRealTimers()
  }
})

it('retires coordinator on silent idle start and clears stale external observer on leave', async () => {
  const f = multiFixture()
  const activityListeners = new Set<() => void>()
  let activeId: string | undefined
  Object.assign(f.alpha.voice, {
    activeSessionId: () => activeId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const coordinator = f.sharedVoice(() => f.alpha.voice, (listener) => {
    activityListeners.add(listener)
    return () => { activityListeners.delete(listener) }
  })
  try {
    if (coordinator === undefined) throw new Error('expected coordinator')
    f.alpha.callSession.start.mockResolvedValueOnce(undefined)
    const pa = coordinator.participant('alpha')
    const pb = coordinator.participant('beta')
    await pa.join(1)
    await flush()
    vi.mocked(f.desktop.notice).mockClear()
    await pb.join(1)
    await flush()
    expect(f.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({
      petId: 'beta', call: 'connecting',
    }))
    await pb.leave(1)

    // External chat call: present(1) -> join(2) -> leave(2) must not resurrect stale generation 1.
    Object.assign(f.alpha.callSession, { callOwner: 'chat' })
    activeId = 'chat-s1'
    f.alpha.setCallState({ phase: 'listening', muted: false })
    pa.present?.(1)
    await pa.join(2)
    await pa.leave(2)
    vi.mocked(f.desktop.notice).mockClear()
    for (const listener of activityListeners) listener()
    await flush()
    expect(f.desktop.notice).not.toHaveBeenCalledWith(expect.objectContaining({ petId: 'alpha', generation: 1 }))
  } finally {
    await coordinator?.dispose()
  }
})

it('does not re-attach legacy single-pet mirror while hidden/closed or emit duplicate error notices', async () => {
  const f = fixture()
  const activityListeners = new Set<() => void>()
  let activeId: string | undefined
  Object.assign(f.voice, {
    activeSessionId: () => activeId,
    subscribeActivity: (listener: () => void) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
  })
  const bridge = startPetDesktopBridge({
    remote: f.remote,
    desktop: f.desktop,
    failureText: '失败',
    actionFailedText: '失败',
    sessionFailedText: '失败',
    queryBalance: async () => null,
    startChat: f.startChat,
    newSession: f.newSession,
    openSession: f.openSession,
    voice: () => f.voice,
    watchActivity: (listener) => {
      activityListeners.add(listener)
      return () => { activityListeners.delete(listener) }
    },
    onError: f.onError,
  })
  try {
    await flush()
    f.asset.resolve({ mime: 'video/webm', dataBase64: 'a', digest: 'a' })
    f.emit({ type: 'ready', generation: 2 }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()

    Object.assign(f.callSession, { callOwner: 'chat' })
    activeId = 'chat-err'
    f.setCallState({ phase: 'error', error: 'boom' })
    vi.mocked(f.desktop.notice).mockClear()
    for (const listener of activityListeners) listener()
    for (const listener of activityListeners) listener()
    await flush()
    expect(vi.mocked(f.desktop.notice).mock.calls.filter(([n]) => n.call === 'failed')).toHaveLength(0)

    f.setCallState({ phase: 'listening', muted: false })
    f.emit({ type: 'hide-request', generation: 2 }); await flush()
    vi.mocked(f.desktop.notice).mockClear()
    for (const listener of activityListeners) listener()
    await flush()
    expect(vi.mocked(f.desktop.notice).mock.calls.filter(([n]) => n.call === 'connected')).toHaveLength(0)
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('replays panic-hide on initial activation and across re-activation when setPanicHidden(true) was called before activation', async () => {
  const f = fixture()
  f.first.appearance = f.first.pendingAppearance
  f.first.pendingAppearance = null
  f.first.renderer.ready = true
  const bridge = f.start()
  try {
    await flush()
    // Set panicHidden before the native renderer finishes activating.
    bridge.setPanicHidden?.(true)
    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'panic-hide' }))

    f.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
    f.emit({ type: 'prepared', generation: 2, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 2, requestId: 'resume:1', appearanceRevision: 1 }); await flush()

    expect(f.desktop.command).toHaveBeenCalledWith({
      kind: 'panic-hide',
      generation: 2,
      hidden: true,
    })

    // A later generation re-activation (e.g. reconnect / window recreate) must also receive panic-hide.
    vi.mocked(f.desktop.command).mockClear()
    f.push({
      ...f.first,
      revision: f.first.revision + 1,
      renderer: { ...f.first.renderer, generation: 3, ready: false },
    })
    await flush()
    f.emit({ type: 'prepared', generation: 3, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 3, requestId: 'resume:1', appearanceRevision: 1 }); await flush()

    expect(f.desktop.command).toHaveBeenCalledWith({
      kind: 'panic-hide',
      generation: 3,
      hidden: true,
    })

    // Clearing panicHidden sends hidden: false, and subsequent re-activation does not emit spurious panic-hide.
    vi.mocked(f.desktop.command).mockClear()
    bridge.setPanicHidden?.(false)
    expect(f.desktop.command).toHaveBeenCalledWith({
      kind: 'panic-hide',
      generation: 3,
      hidden: false,
    })
    vi.mocked(f.desktop.command).mockClear()
    f.push({
      ...f.first,
      revision: f.first.revision + 2,
      renderer: { ...f.first.renderer, generation: 4, ready: false },
    })
    await flush()
    f.emit({ type: 'prepared', generation: 4, requestId: 'resume:1', appearanceRevision: 1, ok: true }); await flush()
    f.emit({ type: 'activated', generation: 4, requestId: 'resume:1', appearanceRevision: 1 }); await flush()

    expect(f.desktop.command).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'panic-hide' }))
  } finally {
    await bridge.dispose()
    await bridge.done
  }
})

it('P1-6: reverts visible when hide-request configure fails, never skips fail(error) when discard throws, and preserves dragged placement on revision conflict', async () => {
  // 1. hide-request configure failure reverts visible so subsequent global-voice-toggle still works.
  const f1 = fixture()
  f1.remote.transcribeSpeech = vi.fn(async () => '测试')
  f1.remote.sendEphemeralChat = vi.fn(async () => ({ ok: true, reply: '收到' }))
  const recordSpeech = vi.fn(async () => ({ stop: vi.fn(async () => 'AQID'), cancel: vi.fn() }))
  const f1Bridge = startPetDesktopBridge({
    remote: f1.remote,
    desktop: f1.desktop,
    failureText: '桌宠操作失败',
    actionFailedText: '动作未执行',
    sessionFailedText: '无法打开新会话',
    queryBalance: vi.fn(async () => null),
    startChat: f1.startChat,
    newSession: f1.newSession,
    currentSession: () => SessionId('hide-revert-sess'),
    openSession: f1.openSession,
    recordSpeech,
    onError: f1.onError,
  })
  try {
    await flush()
    f1.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
    f1.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    f1.emit({ type: 'activated', generation: 2, requestId: 'candidate', appearanceRevision: 1 }); await flush()
    f1.emit({ type: 'visibility-state', generation: 2, visible: true }); await flush()

    vi.mocked(f1.remote.configure).mockRejectedValueOnce(new Error('hide revision conflict'))
    f1.emit({ type: 'hide-request', generation: 2 }); await flush()
    expect(f1.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'hide revision conflict' }))

    f1.emit({ type: 'global-voice-toggle', generation: 2 }); await flush()
    expect(recordSpeech).toHaveBeenCalledOnce()
  } finally {
    await f1Bridge.dispose()
    await f1Bridge.done
  }

  // 2. prepared catch still calls fail(error) even when desktop.discard rejects.
  const f2 = fixture()
  const f2Bridge = f2.start()
  try {
    await flush()
    f2.asset.resolve({ mime: 'video/webm', dataBase64: 'video', digest: 'digest' }); await flush()
    const confirmError = new Error('confirm rpc dropped')
    vi.mocked(f2.remote.confirmAppearance).mockRejectedValueOnce(confirmError)
    vi.mocked(f2.desktop.discard).mockRejectedValueOnce(new Error('discard ipc closed'))

    f2.emit({ type: 'prepared', generation: 2, requestId: 'candidate', appearanceRevision: 1, ok: true }); await flush()
    expect(f2.onError).toHaveBeenCalledWith(confirmError)
    expect(f2.desktop.notice).toHaveBeenCalledWith(expect.objectContaining({ generation: 2 }))
  } finally {
    await f2Bridge.dispose()
    await f2Bridge.done
  }

  // 3. placement revision conflict keeps the user's dragged position instead of snapping back to stale frame.placement.
  const f3 = fixture()
  const f3Bridge = await activateCommitted(f3)
  try {
    const opensBeforeDrag = vi.mocked(f3.desktop.open).mock.calls.length
    const dragged = { ...f3.first.placement, x: 520, y: 410 }
    vi.mocked(f3.remote.configure).mockRejectedValueOnce(new Error('revision conflict'))

    f3.emit({ type: 'placement', generation: 2, bounds: dragged }); await flush()
    expect(f3.desktop.open).toHaveBeenCalledTimes(opensBeforeDrag)

    // A later watch frame with bumped revision and same stale placement also must NOT snap back.
    f3.push({ ...f3.first, revision: 4, placement: { ...f3.first.placement } }); await flush()
    expect(f3.desktop.open).toHaveBeenCalledTimes(opensBeforeDrag)

    // An explicit Settings placement change (different from stale origin) DOES apply.
    const explicitSettings = { x: 800, y: 600, width: 320, height: 320 }
    f3.push({ ...f3.first, revision: 5, placement: explicitSettings }); await flush()
    expect(f3.desktop.open).toHaveBeenCalledTimes(opensBeforeDrag + 1)
    expect(f3.desktop.open).toHaveBeenLastCalledWith({
      generation: 2, bounds: explicitSettings, visible: true, sizePercent: 20,
    })
  } finally {
    await f3Bridge.dispose()
    await f3Bridge.done
  }
})

it('PetInv-2 P1-5: does not swallow drag-back to origin while write is in flight and retries once on pet/revision-conflict with latest revision', async () => {
  // 1. Drag A -> B, then drag back to A while configure(B) is still in flight: A must NOT be swallowed.
  const f1 = fixture()
  const bridge1 = await activateCommitted(f1)
  try {
    const origin = { ...f1.first.placement }
    const moved = { ...origin, x: origin.x + 180, y: origin.y + 40 }
    const firstSave = deferred<PetView>()
    vi.mocked(f1.remote.configure)
      .mockImplementationOnce(async () => await firstSave.promise)
      .mockResolvedValueOnce({ ...f1.first, revision: 5, placement: origin })

    f1.emit({ type: 'placement', generation: 2, bounds: moved })
    await flush()
    expect(f1.remote.configure).toHaveBeenCalledTimes(1)
    expect(f1.remote.configure).toHaveBeenLastCalledWith({ placement: moved }, 3, expect.any(AbortSignal))

    f1.emit({ type: 'placement', generation: 2, bounds: origin })
    await flush()
    firstSave.resolve({ ...f1.first, revision: 4, placement: moved })
    await flush()

    expect(f1.remote.configure).toHaveBeenCalledTimes(2)
    expect(f1.remote.configure).toHaveBeenLastCalledWith({ placement: origin }, 4, expect.any(AbortSignal))
    expect(f1.onError).not.toHaveBeenCalled()
  } finally {
    await bridge1.dispose()
    await bridge1.done
  }

  // 2. pet/revision-conflict retries once against the latest revision instead of dropping placementPending.
  const f2 = fixture()
  const bridge2 = await activateCommitted(f2)
  try {
    const dragged = { ...f2.first.placement, x: 460, y: 310 }
    const conflictSave = deferred<PetView>()
    vi.mocked(f2.remote.configure)
      .mockImplementationOnce(async () => await conflictSave.promise)
      .mockResolvedValueOnce({ ...f2.first, revision: 5, placement: dragged })

    f2.emit({ type: 'placement', generation: 2, bounds: dragged })
    await flush()
    expect(f2.remote.configure).toHaveBeenCalledTimes(1)
    expect(f2.remote.configure).toHaveBeenLastCalledWith({ placement: dragged }, 3, expect.any(AbortSignal))

    // Watch advances revision to 4 while the initial write is in flight, then the initial write fails with pet/revision-conflict.
    f2.push({ ...f2.first, revision: 4, profile: { ...f2.first.profile, name: '并发更新' } })
    await flush()
    conflictSave.reject(new RemoteError('pet/revision-conflict', 'pet: revision conflict', {}))
    await flush()

    expect(f2.remote.configure).toHaveBeenCalledTimes(2)
    expect(f2.remote.configure).toHaveBeenLastCalledWith({ placement: dragged }, 4, expect.any(AbortSignal))
    expect(f2.onError).not.toHaveBeenCalled()
  } finally {
    await bridge2.dispose()
    await bridge2.done
  }
})
