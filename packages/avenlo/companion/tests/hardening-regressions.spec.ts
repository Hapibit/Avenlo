import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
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
})
