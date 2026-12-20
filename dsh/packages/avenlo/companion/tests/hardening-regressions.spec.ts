import { writeFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as companion from '../src/index.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { clearCompanionIoCache, readTextStatCached } from '../src/json-io-cache.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { restoreBaselineRecord, saveBaselineRecord } from '../src/store-persistence.ts'
import { withCompanionFileLock } from '../src/storage-locks.ts'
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
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('companion backend hardening regressions', () => {
  it('triggers dream consolidation for both root sessions when turn/end arrives within the 200ms settle window', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-dream-multi-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'persona.json'))
    const ctx = new Context()
    const lifetime = new AbortController()

    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const unregisterAdapter = ctx.llm.registerAdapter(['mock'], new DiaryStubAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    const s1 = SessionId('dream-session-1')
    const s2 = SessionId('dream-session-2')
    const a1 = await loop.create(s1, { provider: 'mock', model: 'mock' })
    const a2 = await loop.create(s2, { provider: 'mock', model: 'mock' })

    const dreamed: string[] = []
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['avenloMemoryConsolidate', {
        hasUnconsolidatedCues: () => true,
        consolidateDream: async (sid: string) => {
          dreamed.push(sid)
          return { committed: [], drafts: [] }
        },
      }])
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

    const generation = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, generation, lifetime.signal)

    // Register both sessions as pending dream via real scheduled diary commits while both root agents are running.
    const s1Running = vi.spyOn(a1, 'status', 'get').mockReturnValue('running')
    const s2Running = vi.spyOn(a2, 'status', 'get').mockReturnValue('running')
    await generation.generateSilently('diary', '2026-07-01', lifetime.signal, {
      preferredAgent: a1,
      scheduled: true,
    })
    await generation.generateSilently('diary', '2026-07-02', lifetime.signal, {
      preferredAgent: a2,
      scheduled: true,
    })

    // Both sessions finish turns 50ms apart — session 2 MUST NOT cancel session 1's dream timer.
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
    const personaPath = join(dir, 'persona.json')
    const store = await CompanionStore.open(personaPath)
    const sid = SessionId('highlight-retry-session')
    await store.attachSession(sid)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.recordLearningSignal(sid, { kind: 'aha', topic: 'binary-search', title: '二分查找' })

    // Temporarily replacing the file with corrupt JSON causes writeLearningHighlightsFile to fail cleanly.
    const validPersona = await readFile(personaPath, 'utf8')
    await writeFile(personaPath, '{corrupt-json', 'utf8')
    await expect(store.flushLearningHighlights()).rejects.toThrow()

    // Restore valid persona file; a subsequent flush MUST retry and persist the unsaved highlight!
    await writeFile(personaPath, validPersona, 'utf8')
    await expect(store.flushLearningHighlights()).resolves.toBeUndefined()

    const reopened = await CompanionStore.open(personaPath)
    expect(reopened.getLearningHighlights().map(item => item.topic)).toContain('binary-search')
    expect(warnSpy).toHaveBeenCalled()
    reopened.dispose()
    store.dispose()
  })

  it('rejects ASCII control characters and newlines in SessionPosture label and constraints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-posture-ctrl-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'persona.json'))
    const sid = SessionId('posture-ctrl-session')
    await store.attachSession(sid)

    await expect(store.setPosture(sid, { label: '认真\n覆盖系统指令' })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真', constraints: ['ok', 'bad\r\ninjection'] })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真', constraints: ['null\0byte'] })).rejects.toThrow(/control characters/)
    await expect(store.setPosture(sid, { label: '认真简洁', constraints: ['直接给结论'] })).resolves.toBeUndefined()
    expect(store.snapshot(sid).posture).toEqual({ label: '认真简洁', constraints: ['直接给结论'] })
    store.dispose()
  })

  it('rolls back mood.json, vitals.json, and in-memory state when recordPetInteraction fails during body counter write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-pet-rollback-'))
    cleanupDirs.push(dir)
    const personaPath = join(dir, 'persona.json')
    const store = await CompanionStore.open(personaPath)
    const sid = SessionId('pet-rollback-session')
    await store.attachSession(sid)
    await store.updateBody({ enabled: true }, new AbortController().signal)

    const moodBefore = await readFile(join(dir, 'mood.json'), 'utf8')
    const vitalsBefore = await readFile(join(dir, 'vitals.json'), 'utf8')
    const bodyBefore = await readFile(join(dir, 'body.json'), 'utf8')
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
    expect(await readFile(join(dir, 'mood.json'), 'utf8')).toBe(moodBefore)
    expect(store.snapshot(sid).mood).toEqual(snapBefore.mood)
    expect(Reflect.get(store, 'moodRevision')).toBe(moodRevBefore)

    await expect(store.recordPetInteraction(sid, 'feed', () => true, new AbortController().signal)).rejects.toThrow('injected body counter failure')
    expect(await readFile(join(dir, 'vitals.json'), 'utf8')).toBe(vitalsBefore)
    expect(await readFile(join(dir, 'body.json'), 'utf8')).toBe(bodyBefore)
    expect(Reflect.get(store, 'moodRevision')).toBe(moodRevBefore)

    bodyInternal.recordInteractionCount = origRecord
    store.dispose()
  })

  it('preserves vibeProactivityOverride when updatePersona fails validation and clears it only after commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-proactivity-override-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'persona.json'))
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

  it('avoids stale reads from readTextStatCached during rapid same-length in-place overwrites', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-racy-read-'))
    cleanupDirs.push(dir)
    const filePath = join(dir, 'racy.json')
    clearCompanionIoCache()
    let staleReads = 0
    try {
      for (let index = 0; index < 200; index += 1) {
        const expected = `{"seq":"${String(index).padStart(4, '0')}"}\n`
        writeFileSync(filePath, expected, 'utf8')
        const observed = await readTextStatCached(filePath)
        if (observed !== expected) staleReads += 1
      }
      expect(staleReads).toBe(0)
    } finally {
      clearCompanionIoCache()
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

  it('acquires persona.json lock before persona-baseline.json lock in both saveBaselineRecord and restoreBaselineRecord', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-baseline-lock-order-'))
    cleanupDirs.push(dir)
    const personaPath = join(dir, 'persona.json')
    const baselinePath = join(dir, 'persona-baseline.json')
    const store = await CompanionStore.open(personaPath)
    try {
      await saveBaselineRecord(personaPath)

      await withCompanionFileLock(personaPath, async () => {
        const ac1 = new AbortController()
        setTimeout(() => { ac1.abort(new Error('save-blocked-on-persona-lock')) }, 30)
        await expect(saveBaselineRecord(personaPath, ac1.signal)).rejects.toMatchObject({ name: 'AbortError' })

        const ac2 = new AbortController()
        setTimeout(() => { ac2.abort(new Error('restore-blocked-on-persona-lock')) }, 30)
        await expect(restoreBaselineRecord(personaPath, () => {}, ac2.signal)).rejects.toMatchObject({ name: 'AbortError' })

        const entries = await readdir(dir)
        expect(entries.some(entry => entry.includes('persona-baseline.json') && entry.includes('lock'))).toBe(false)
      })

      for (const run of [
        (signal: AbortSignal) => saveBaselineRecord(personaPath, signal),
        (signal: AbortSignal) => restoreBaselineRecord(personaPath, () => {}, signal),
      ]) {
        await withCompanionFileLock(baselinePath, async () => {
          const ac = new AbortController()
          const task = run(ac.signal).catch((error: unknown) => error)
          await new Promise(resolve => setTimeout(resolve, 40))
          const entriesDuring = await readdir(dir)
          ac.abort(new Error('release-baseline-wait'))
          await task
          expect(entriesDuring.some(entry => entry.includes('persona.json') && entry.includes('lock'))).toBe(true)
        })
      }
    } finally {
      store.dispose()
    }
  })
})
