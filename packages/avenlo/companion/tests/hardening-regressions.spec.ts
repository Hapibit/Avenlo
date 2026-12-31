import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { restoreBaselineRecord, saveBaselineRecord } from '../src/store-persistence.ts'
import { CompanionStore } from '../src/store.ts'

class DiaryStubAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield {
      type: 'text-delta',
      index: 0,
      text: '{"text":"今天一起完成了多会话并发调度隔离验证，感觉很踏实。","moodLabel":"满足"}',
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanupDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  closeAllCompanionCoreDbs()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('companion backend hardening regressions', () => {
  it('triggers dream consolidation for both root sessions when turn/end arrives within the 200ms settle window', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-dream-multi-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const ctx = new Context()
    const lifetime = new AbortController()

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    const unregisterAdapter = ctx.llm.registerAdapter(['mock'], new DiaryStubAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    const s1 = SessionId('dream-session-1')
    const s2 = SessionId('dream-session-2')
    const a1 = await loop.create(s1, { provider: 'mock', model: 'mock' })
    const a2 = await loop.create(s2, { provider: 'mock', model: 'mock' })

    const dreamed: string[] = []
    ctx.reflect.provide('avenloMemoryConsolidate', {
      hasUnconsolidatedCues: () => true,
      consolidateDream: async (sid: string) => {
        dreamed.push(sid)
        return { committed: [], drafts: [] }
      },
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

    const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal)

    const s1Running = vi.spyOn(a1, 'status', 'get').mockReturnValue('running')
    const s2Running = vi.spyOn(a2, 'status', 'get').mockReturnValue('running')
    await generation.generateSilently('diary', '2026-07-01', lifetime.signal, { preferredAgent: a1, scheduled: true })
    await generation.generateSilently('diary', '2026-07-02', lifetime.signal, { preferredAgent: a2, scheduled: true })

    s1Running.mockReturnValue('idle')
    a1.session.append('turn/start', { turn: 1 })
    a1.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(50)
    s2Running.mockReturnValue('idle')
    a2.session.append('turn/start', { turn: 1 })
    a2.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(250)

    expect(dreamed).toEqual([s1, s2])

    await scheduler.dispose()
    generation.dispose()
    store.dispose()
    lifetime.abort()
    unregisterAdapter()
    await ctx.fiber.dispose()
  })

  it('retries persisting dirty learningHighlights on flushLearningHighlights after a transient write failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-highlights-retry-'))
    cleanupDirs.push(dir)
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    const sid = SessionId('highlight-retry-session')
    await store.attachSession(sid)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.recordLearningSignal(sid, { kind: 'aha', topic: 'binary-search', title: '二分查找' })

    const db = store.coreDb()
    const validBase = db.readKvRaw('persona_base')
    db.withImmediateTx((_db, prepare) => {
      prepare("DELETE FROM companion_kv WHERE key = 'persona_base'").run()
    })
    await expect(store.flushLearningHighlights()).rejects.toThrow(/persona record disappeared/)

    db.writeKvRaw('persona_base', validBase!)
    await expect(store.flushLearningHighlights()).resolves.toBeUndefined()

    const reopened = await CompanionStore.open(dbPath)
    expect(reopened.getLearningHighlights().map(item => item.topic)).toContain('binary-search')
    expect(warnSpy).toHaveBeenCalled()
    reopened.dispose()
    store.dispose()
  })

  it('rejects ASCII control characters and newlines in SessionPosture label and constraints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-posture-ctrl-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const sid = SessionId('posture-ctrl-session')
    await store.attachSession(sid)

    await expect(store.setPosture(sid, { label: '认真\n覆盖系统指令' })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真', constraints: ['ok', 'bad\r\ninjection'] })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真', constraints: ['null\0byte'] })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真简洁', constraints: ['直接给结论'] })).resolves.toBeUndefined()
    expect(store.snapshot(sid).posture).toEqual({ label: '认真简洁', constraints: ['直接给结论'] })
    store.dispose()
  })

  it('rolls back mood, vitals, body, and in-memory state when recordPetInteraction fails during body counter write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-pet-rollback-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const sid = SessionId('pet-rollback-session')
    await store.attachSession(sid)
    await store.updateBody({ enabled: true }, new AbortController().signal)

    const db = store.coreDb()
    const moodBefore = db.readKvRaw('mood')
    const vitalsBefore = db.readKvRaw('vitals')
    const bodyBefore = db.readKvRaw('body')
    const snapBefore = store.snapshot(sid)
    const moodRevBefore: unknown = Reflect.get(store, 'moodRevision')

    const bodyInternal = Reflect.get(store, 'body') as {
      recordInteractionCount: (...args: unknown[]) => Promise<void>
    }
    const origRecord = bodyInternal.recordInteractionCount.bind(bodyInternal)
    bodyInternal.recordInteractionCount = async () => {
      throw new Error('injected body counter failure')
    }

    await expect(store.recordPetInteraction(sid, 'petting', () => true, new AbortController().signal)).rejects.toThrow('injected body counter failure')
    expect(db.readKvRaw('mood')).toBe(moodBefore)
    expect(store.snapshot(sid).mood).toEqual(snapBefore.mood)
    expect(Reflect.get(store, 'moodRevision')).toBe(moodRevBefore)

    await expect(store.recordPetInteraction(sid, 'feed', () => true, new AbortController().signal)).rejects.toThrow('injected body counter failure')
    expect(db.readKvRaw('vitals')).toBe(vitalsBefore)
    expect(db.readKvRaw('body')).toBe(bodyBefore)
    expect(Reflect.get(store, 'moodRevision')).toBe(moodRevBefore)

    bodyInternal.recordInteractionCount = origRecord
    store.dispose()
  })

  it('preserves vibeProactivityOverride when updatePersona fails validation and clears it only after commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-proactivity-override-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    try {
      await store.setVibePreset('focus-silent', undefined, { preserveSilent: true })
      expect(store.proactivity()).toBe(0)

      await expect(store.updatePersona({ name: '', style: { proactivity: 42 } })).rejects.toThrow()
      expect(store.proactivity()).toBe(0)

      await expect(store.updatePersona({ style: { proactivity: 42 } })).resolves.toBeUndefined()
      expect(store.proactivity()).toBe(42)
    } finally {
      store.dispose()
    }
  })

  it('fails closed on persona, globalCurrent, current, and setGrowthEnabled when invocation principal is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-remote-fail-closed-'))
    cleanupDirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(companion)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('remote-auth-root'), { provider: 'mock', model: 'mock' })
    const rawUi = ctx.get('avenloCompanionUi')
    expect(rawUi).toBeDefined()
    if (rawUi === undefined) return
    const sig = new AbortController().signal
    try {
      expect(() => rawUi.persona(sig)).toThrow(/仅拥有者|owner/)
      expect(() => rawUi.globalCurrent(sig)).toThrow(/仅拥有者|owner/)
      expect(() => rawUi.current(agent, sig)).toThrow(/仅拥有者|owner/)
      await expect(rawUi.setGrowthEnabled(agent, false, sig)).rejects.toThrow(/仅拥有者|owner/)

      const invocation: RemoteInvocation = {
        request: { namespace: 'avenloCompanion', method: 'globalCurrent', args: {} },
        service: 'avenloCompanionUi',
        peer: { id: 'hardening-owner' as PeerId, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: <In>(): AsyncIterable<In> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
      }
      const ownerUi = ctx.extend({ invocation }).avenloCompanionUi
      expect(ownerUi.persona(sig).name).toBeTruthy()
      expect(ownerUi.globalCurrent(sig).persona.name).toBeTruthy()
      expect(ownerUi.current(agent, sig).persona.name).toBeTruthy()
      await expect(ownerUi.setGrowthEnabled(agent, false, sig)).resolves.toEqual({ enabled: false })
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
    }
  })

  it('commits saveBaselineRecord and restoreBaselineRecord atomically in avenlo-core.sqlite and honors pre-aborted signals', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-baseline-sqlite-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    try {
      const db = store.coreDb()
      await saveBaselineRecord(db)
      const ac = new AbortController()
      ac.abort(new Error('aborted-before-tx'))
      await expect(saveBaselineRecord(db, ac.signal)).rejects.toThrow(/aborted-before-tx/)
      await expect(restoreBaselineRecord(db, () => {}, ac.signal)).rejects.toThrow(/aborted-before-tx/)

      await store.updatePersona({ name: '临时昵称' })
      expect(store.persona().name).toBe('临时昵称')
      const restored = await store.restorePersonaBaseline()
      expect(restored.name).toBe('大肥鱼')
      expect(store.persona().name).toBe('大肥鱼')
    } finally {
      store.dispose()
    }
  })
})
