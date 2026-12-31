import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import * as companion from '../../companion/src/index.ts'
import * as pet from '../src/index.ts'
import { closeAllPetCoreDbs } from '../src/core-db-client.ts'
import { FlowBreakTracker } from '../src/flow-break.ts'
import { PetUiRemote } from '../src/remote.ts'
import { buildStartupGreeting } from '../src/state.ts'
import { PetStore } from '../src/store.ts'
import { TodoStore } from '../src/todo-store.ts'
import type { PetId } from '../src/types.ts'
import { hasRecentWhisper } from '../src/whisper-output.ts'
import { installMockPetAuxiliaryModel } from './test-llm-mock.ts'

function ownerRemoteFor(ctx: Context, _remote: PetUiRemote): PetUiRemote {
  const principal: Principal = { kind: 'owner' }
  const sig = new AbortController().signal
  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloPet', method: 'requestWhisper', args: {} },
    service: 'avenloPetUi',
    peer: { id: brandString<PeerId>('wave1a-pet-peer'), ctx, principal, interactions: 'none', signal: sig, dispose: async () => {} },
    signal: sig,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation }).avenloPetUi
}

class DeltaAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(private readonly replyText: string) { super() }
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.replyText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.replyText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ErrorAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'provider_error', message: 'simulated failure' } } }
  }
  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: { provider, id: model, name: model, inputModalities: ['text'], defaultMaxTokens: 4096 },
      stream: req => this.stream(req),
    }
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  closeAllPetCoreDbs()
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-wave1a-pet-'))
  cleanup.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-wave1a-pet-')) throw new Error('unexpected cleanup')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

describe('avenlo-pet todo notifications, whisper dedup, flow-break notices, and silent mode', () => {
  it('notifies TodoStore subscribers only when persisted state commits', async () => {
    const dir = await createTempDir()
    let clock = 1_000
    const store = new TodoStore(join(dir, 'avenlo-core.sqlite'), () => ++clock)
    cleanup.push(async () => { store.dispose() })
    const calls = vi.fn()
    const off = store.subscribe(calls)
    const created = await store.create({ text: '整理错题本', dueAt: 50_000 })
    expect(calls).toHaveBeenCalledTimes(1)
    await expect(store.update(created.id, { done: true }, created.updatedAt - 1)).rejects.toThrow(/已变化/)
    expect(calls).toHaveBeenCalledTimes(1)
    await store.update(created.id, { done: true }, created.updatedAt)
    expect(calls).toHaveBeenCalledTimes(2)
    off()
    await store.remove(created.id, clock)
    expect(calls).toHaveBeenCalledTimes(2)
  })

  it('deduplicates across pets using a 6-item recent whisper ring buffer', async () => {
    const dir = await createTempDir()
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('wave1a-dedup-root')
    const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })

    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanup.push(() => store.close())
    const signal = new AbortController().signal
    const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
    await store.configure({ enabled: true }, store.view().revision, signal)
    store.rendererReady(null, store.view().renderer.generation)

    const primaryId = brandString<PetId>('avenlo-pet')
    const added = await store.addPet(primaryId, '小二', store.collectionView().revision, signal)
    store.rendererReadyFor(added.petId, null, store.viewFor(added.petId).renderer.generation)

    const lines = [
      '先喝一口温水再看下一段代码吧',
      '窗外好像起风了，肩膀别绷太紧',
      '刚才那个接口对齐得挺利落的',
      '歇半分钟伸个懒腰再继续',
      '把这步测试跑通咱们就喘口气',
      '桌面右下角也在安静陪着你',
    ]
    for (let i = 0; i < lines.length; i++) {
      const targetPet = i % 2 === 0 ? primaryId : added.petId
      const reqId = `req-${i}`
      const msg = createUserMessage({ source: { kind: 'avenlo-pet-whisper', petId: targetPet, sessionId, requestId: reqId }, content: [{ type: 'text', text: 'hi' }] })
      const tok = store.beginWhisperFor(targetPet, agent, reqId, msg, Date.now() + 60_000, signal)
      expect(store.completeTransientWhisper(targetPet, agent, reqId, msg, tok, lines[i]!, true)).toBe(true)
    }

    expect(hasRecentWhisper(lines[0]!, store.recentWhisperLines())).toBe(true)
    const dupReq = 'req-dup'
    const dupMsg = createUserMessage({ source: { kind: 'avenlo-pet-whisper', petId: added.petId, sessionId, requestId: dupReq }, content: [{ type: 'text', text: 'hi' }] })
    const dupTok = store.beginWhisperFor(added.petId, agent, dupReq, dupMsg, Date.now() + 60_000, signal)
    expect(store.completeTransientWhisper(added.petId, agent, dupReq, dupMsg, dupTok, '先喝一口温水再看下一段代码吧！', true)).toBe(false)
    expect(store.completeTransientWhisper(added.petId, agent, dupReq, dupMsg, dupTok, '换个全新的轻松话题聊聊吧！', true)).toBe(true)
    expect(hasRecentWhisper(lines[0]!, store.recentWhisperLines())).toBe(false)
  })

  it('projects pushSilentNotice onto idle ready pets without overriding pending whispers and expires cleanly', async () => {
    vi.useFakeTimers()
    const dir = await createTempDir()
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const sessionId = SessionId('wave1a-notice-root')
    const agent = await loop.create(sessionId, { provider: 'mock', model: 'mock' })
    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanup.push(() => store.close())
    const signal = new AbortController().signal
    const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
    await store.configure({ enabled: true }, store.view().revision, signal)
    store.rendererReady(null, store.view().renderer.generation)

    const primaryId = brandString<PetId>('avenlo-pet')
    expect(store.pushSilentNotice(sessionId, '喝口水休息一下～', 2000)).toBe(true)
    expect(store.whisperFor(primaryId)).toMatchObject({ sessionId, text: '喝口水休息一下～' })
    expect(agent.session.snapshotEvents()).toEqual([])

    vi.advanceTimersByTime(2001)
    expect(store.whisperFor(primaryId)).toBeNull()

    const reqId = 'pending-req'
    const msg = createUserMessage({ source: { kind: 'avenlo-pet-whisper', petId: primaryId, sessionId, requestId: reqId }, content: [{ type: 'text', text: 'hi' }] })
    store.beginWhisperFor(primaryId, agent, reqId, msg, Date.now() + 60_000, signal)
    expect(store.pushSilentNotice(sessionId, '不会覆盖进行中的短句', 2000)).toBe(false)
  })

  it('renders custom startup greeting period tags, variables, and deterministic rotation', () => {
    const morning = new Date('2026-11-22T09:15:00')
    const night = new Date('2026-11-22T23:30:00')
    const templates = [
      '[早]{greeting}，{name}今日状态：{mood}',
      '[早]{name}今天也在认真陪你～',
      '[夜]夜深了，{name}伴你收尾（{mood}）',
      '通用兜底：{name}',
    ]
    expect(buildStartupGreeting({ name: '阿鱼', now: morning, moodLabel: '专注', lines: templates, cursor: 0 })).toBe('上午好，阿鱼今日状态：专注')
    expect(buildStartupGreeting({ name: '阿鱼', now: morning, moodLabel: '专注', lines: templates, cursor: 1 })).toBe('阿鱼今天也在认真陪你～')
    expect(buildStartupGreeting({ name: '阿鱼', now: night, moodLabel: '犯困', lines: templates, cursor: 0 })).toBe('夜深了，阿鱼伴你收尾（犯困）')
  })

  it('injects ambient + upcoming todos via 0.4 prepared.stream and fails cleanly on provider error', async () => {
    const dir = await createTempDir()
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const noEphAdapter = new DeltaAdapter('没有临时流也能自然陪伴～')
    const errorAdapter = new ErrorAdapter()
    ctx.llm.registerAdapter(['fallback-only'], noEphAdapter)
    ctx.llm.registerAdapter(['error-provider'], errorAdapter)
    installMockPetAuxiliaryModel(ctx)

    const loop = await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('wave1a-remote-fallback')
    const agent = await loop.create(sid, { provider: 'fallback-only', model: 'fallback-model' })

    const dbPath = join(dir, 'avenlo-core.sqlite')
    const todos = new TodoStore(dbPath)
    cleanup.push(async () => { todos.dispose() })
    await todos.create({ text: '提交周报', dueAt: Date.now() + 3_600_000 })
    const store = await PetStore.open(join(dir, 'avenlo-core.sqlite'))
    cleanup.push(() => store.close())
    const signal = new AbortController().signal
    const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
    const pending = await store.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
    await store.confirmAppearance(pending.pendingAppearance!.requestId, true, '', signal)
    await store.configure({ enabled: true }, store.view().revision, signal)
    store.rendererReady(null, store.view().renderer.generation)

    ctx.reflect.provide('avenloCompanion', {
      silent: () => false,
      ambientNow: () => ({ phase: '晚间专注', summary: '在桌边看你写代码', duePromises: [{ title: '提醒喝水' }] }),
    })

    const lifetime = new AbortController()
    cleanup.push(async () => { lifetime.abort() })
    const remote = new PetUiRemote(ctx, store, lifetime.signal, todos)
    const ownerRemote = ownerRemoteFor(ctx, remote)
    await ownerRemote.requestWhisper('avenlo-pet', sid, 'fallback-1', undefined, signal)
    await vi.waitFor(() => {
      expect(store.whisperFor(brandString<PetId>('avenlo-pet'))?.text).toBe('没有临时流也能自然陪伴～')
    })
    expect(noEphAdapter.requests).toHaveLength(1)
    const userMsg = JSON.stringify(noEphAdapter.requests[0]?.messages)
    expect(userMsg).toContain('提交周报')
    expect(userMsg).toContain('在桌边看你写代码')
    expect(agent.session.snapshotEvents()).toEqual([])

    // Verify provider error fails the whisper cleanly without publishing:
    const sid2 = SessionId('wave1a-remote-no-bypass')
    const dir2 = await createTempDir()
    const ctx2 = new Context()
    cleanup.push(() => ctx2.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false } })
    ctx2.llm.registerAdapter(['error-provider'], errorAdapter)
    installMockPetAuxiliaryModel(ctx2)
    const loop2 = await mountAgentLoopTestHarness(ctx2)
    await loop2.create(sid2, { provider: 'error-provider', model: 'err-model' })
    const store2 = await PetStore.open(join(dir2, 'avenlo-core.sqlite'))
    cleanup.push(() => store2.close())
    const p2 = await store2.importAppearance(manifest, [{ path: 'idle.webm', dataBase64: 'YQ==' }], 0, signal)
    await store2.confirmAppearance(p2.pendingAppearance!.requestId, true, '', signal)
    await store2.configure({ enabled: true }, store2.view().revision, signal)
    store2.rendererReady(null, store2.view().renderer.generation)
    const remote2 = new PetUiRemote(ctx2, store2, lifetime.signal, todos)
    const ownerRemote2 = ownerRemoteFor(ctx2, remote2)
    await ownerRemote2.requestWhisper('avenlo-pet', sid2, 'no-bypass-1', undefined, signal)
    await vi.waitFor(() => {
      expect(errorAdapter.requests).toHaveLength(1)
    })
    await vi.waitFor(() => {
      expect(store2.whisperFor(brandString<PetId>('avenlo-pet'))).toBeNull()
      expect(ownerRemote2.cancelWhisper('avenlo-pet', 'no-bypass-1', signal)).toBe(false)
    })
  })

  it('tracks continuous work buckets and enforces settle delay, cancellation, silence, proactivity, cooldown, and daily limit in FlowBreakTracker', () => {
    vi.useFakeTimers()
    const base = new Date('2026-11-22T09:00:00').getTime()
    let now = base
    const idle = true
    let silent = false
    let proactivity = 60
    const pushed: string[] = []
    const sid = SessionId('flow-root')

    const tracker = new FlowBreakTracker({
      now: () => now,
      allRootsIdle: () => idle,
      pushNotice: (_s, text) => { pushed.push(text); return true },
      isSilent: () => silent,
      proactivity: () => proactivity,
    })

    // Accumulate 10 buckets then wait >15m -> must reset!
    for (let i = 0; i < 10; i++) {
      now = base + i * 5 * 60_000
      tracker.observe(sid, { type: 'user/message', data: { source: { kind: 'user' } } })
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    now += 16 * 60_000
    tracker.observe(sid, { type: 'turn/start' })
    tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(30_000)
    expect(pushed).toHaveLength(0)

    // Now accumulate 18 buckets and >= 8 completed turns
    const streakStart = now
    for (let i = 0; i < 18; i++) {
      now = streakStart + i * 5 * 60_000
      tracker.observe(sid, { type: 'turn/start' })
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    // New turn/start during 25s settle delay cancels emission
    vi.advanceTimersByTime(10_000)
    now += 10_000
    tracker.observe(sid, { type: 'turn/start' })
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(0)

    // Complete another turn and let 25s settle cleanly
    tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(1)

    // Within 2h cooldown -> blocked even after new streak
    const streak2Start = now + 10 * 60_000
    for (let i = 0; i < 18; i++) {
      now = streak2Start + i * 5 * 60_000
      tracker.observe(sid, { type: 'tool/call' })
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(1)

    // After 2h cooldown, silence / low proactivity blocks; unmuting allows notice #2
    now += 2 * 60 * 60_000 + 60_000
    for (let i = 0; i < 18; i++) {
      now += 5 * 60_000
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    silent = true
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(1)
    silent = false
    proactivity = 30
    tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(1)
    proactivity = 50
    tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(2)

    // Same day after 2h cooldown -> blocked by daily limit = 2
    now += 3 * 60 * 60_000
    for (let i = 0; i < 18; i++) {
      now += 5 * 60_000
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(2)

    // Next calendar day resets daily quota
    now += 24 * 60 * 60_000
    for (let i = 0; i < 18; i++) {
      now += 5 * 60_000
      tracker.observe(sid, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    vi.advanceTimersByTime(25_000)
    expect(pushed).toHaveLength(3)
    tracker.dispose()
  })

  it('preserves persisted silent: true in avenlo-core.sqlite across pet startup vibePreset sync', async () => {
    const dir = await createTempDir()
    vi.stubEnv('DSH_HOME', dir)
    const sig = new AbortController().signal

    const ctx1 = new Context()
    cleanup.push(() => ctx1.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx1, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx1.plugin(PluginState)
    await mountAgentLoopTestHarness(ctx1)
    await ctx1.plugin(companion)
    await ctx1.plugin(pet)

    const compOwner = ctx1.extend({
      invocation: {
        request: { namespace: 'avenloCompanion', method: 'setSilent', args: {} },
        service: 'avenloCompanionUi',
        peer: { id: brandString<PeerId>('comp-startup-peer'), ctx: ctx1, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      },
    }).avenloCompanionUi
    const petUi1 = ctx1.get('avenloPetUi')
    expect(petUi1).toBeDefined()
    if (petUi1 === undefined) throw new Error('missing avenloPetUi')
    const petOwner = ownerRemoteFor(ctx1, petUi1)

    await petOwner.setProactiveSettings({ vibePreset: 'normal-buddy', enabled: true }, sig)
    await compOwner.setSilent(true, sig)
    expect(ctx1.avenloCompanion.silent()).toBe(true)
    await ctx1.fiber.dispose()

    const ctx2 = new Context()
    cleanup.push(() => ctx2.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx2.plugin(PluginState)
    const loop2 = await mountAgentLoopTestHarness(ctx2)
    const root2 = SessionId('startup-vibe-root-2')
    await loop2.create(root2, { provider: 'mock', model: 'mock' })
    await ctx2.plugin(companion)
    await ctx2.plugin(pet)

    const compOwner2 = ctx2.extend({
      invocation: {
        request: { namespace: 'avenloCompanion', method: 'getLifeHeroSnapshot', args: {} },
        service: 'avenloCompanionUi',
        peer: { id: brandString<PeerId>('comp-startup-peer-2'), ctx: ctx2, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      },
    }).avenloCompanionUi

    // Allow async ctx.inject startup sync to settle
    await vi.waitFor(async () => {
      const hero = await compOwner2.getLifeHeroSnapshot(root2, sig)
      expect(hero.vibePreset).toBe('normal-buddy')
    })
    expect(ctx2.avenloCompanion.silent()).toBe(true)
    expect(existsSync(join(dir, 'avenlo', 'avenlo-core.sqlite'))).toBe(true)
    expect(existsSync(join(dir, 'avenlo', 'companion', 'persona.json'))).toBe(false)
  })

  it('publishes Tier B silent notice with actionHint without preempting via conflicting Host playFor commands', async () => {
    let fakeNow = new Date('2026-11-28T10:00:00+08:00').getTime()
    vi.useFakeTimers({ toFake: ['Date'], now: fakeNow })
    const dir = await createTempDir()
    vi.stubEnv('DSH_HOME', dir)
    const sig = new AbortController().signal

    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    const adapter = new DeltaAdapter('早安呀，桌边冒泡打个招呼～')
    ctx.llm.registerAdapter(['mock-sync'], adapter)
    installMockPetAuxiliaryModel(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSession = SessionId('sync-action-root')
    await loop.create(rootSession, { provider: 'mock-sync', model: 'mock-model' })
    await ctx.plugin(pet)

    const petUi = ctx.get('avenloPetUi')
    expect(petUi).toBeDefined()
    if (petUi === undefined) throw new Error('missing avenloPetUi')
    const petOwner = ownerRemoteFor(ctx, petUi)

    const manifestJson = JSON.stringify({
      id: 'sync-action-pet',
      name: '小气泡',
      version: '1.0.0',
      actions: [
        { name: 'idle', file: 'idle.webm', role: 'idle' },
        { name: 'sleep', file: 'sleep.webm', role: 'action' },
        { name: 'walk', file: 'walk.webm', role: 'action' },
        { name: 'happy_bounce', file: 'happy_bounce.webm', role: 'action' },
      ],
    })
    const files = ['idle.webm', 'sleep.webm', 'walk.webm', 'happy_bounce.webm']
      .map(path => ({ path, dataBase64: 'YQ==' }))
    const pending = await petOwner.importAppearance(manifestJson, files, 0, sig)
    expect(pending.pendingAppearance).not.toBeNull()
    if (pending.pendingAppearance === null) throw new Error('missing pendingAppearance')
    const confirmed = await petOwner.confirmAppearance(pending.pendingAppearance.requestId, true, '', sig)
    const configured = await petOwner.configure({ enabled: true }, confirmed.revision, sig)
    petOwner.rendererReady(rootSession, configured.renderer.generation, sig)
    await petOwner.setProactiveSettings({ vibePreset: 'chatty-clingy', enabled: true }, sig)

    const readCurrentCommand = async () => {
      const watchAbort = new AbortController()
      const stream = petOwner.watch(watchAbort.signal)
      const iter = stream[Symbol.asyncIterator]()
      try {
        const frame = await iter.next()
        return frame.done ? null : frame.value.command
      } finally {
        watchAbort.abort()
        await iter.return?.().catch(() => {})
      }
    }
    const readCurrentWhisper = async () => {
      const watchAbort = new AbortController()
      const stream = petOwner.watchWhisper(brandString<PetId>('avenlo-pet'), watchAbort.signal)
      const iter = stream[Symbol.asyncIterator]()
      try {
        const frame = await iter.next()
        return frame.done ? null : frame.value
      } finally {
        watchAbort.abort()
        await iter.return?.().catch(() => {})
      }
    }

    let triggerDigest: (() => void) | undefined
    Reflect.apply(ctx.reflect.provide.bind(ctx.reflect), undefined, ['avenloMemoryDigest', {
      getPetDigest: () => undefined,
      subscribe: (listener: () => void) => {
        triggerDigest = listener
        return () => { triggerDigest = undefined }
      },
    }])

    // 1. daily-first-open Tier B publishes a silent notice with actionHint and does NOT dispatch random Host playFor
    await vi.waitFor(async () => {
      expect(adapter.requests.length).toBeGreaterThanOrEqual(1)
      const whisper = await readCurrentWhisper()
      expect(whisper?.text).toContain('早安呀')
      expect(whisper?.actionHint).toBe('greet')
    })
    expect(await readCurrentCommand()).toBeNull()

    // 2. While an explicit Host play() command is playing, subsequent Tier B notices do NOT preempt it
    const explicitCmd = await petOwner.play('happy_bounce', confirmed.appearance!.revision, sig)
    expect(petOwner.report({
      petId: explicitCmd.petId,
      sessionId: explicitCmd.sessionId,
      playbackId: explicitCmd.playbackId,
      commandId: explicitCmd.commandId,
      appearanceRevision: explicitCmd.appearanceRevision,
      rendererGeneration: explicitCmd.rendererGeneration,
      status: 'playing',
    }, sig)).toBe('ok')

    fakeNow += 15 * 60_000
    vi.setSystemTime(fakeNow)
    triggerDigest?.()
    await vi.waitFor(() => {
      expect(adapter.requests.length).toBeGreaterThanOrEqual(2)
    })
    const duringPlayingCmd = await readCurrentCommand()
    expect(duringPlayingCmd?.playbackId).toBe(explicitCmd.playbackId)
    expect(duringPlayingCmd?.status).toBe('playing')
  })
})
