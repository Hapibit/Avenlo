import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { CompanionLifeScheduler } from '../src/life-scheduler.ts'
import { computeRelationshipSummary } from '../src/relationship.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionStore } from '../src/store.ts'

function toAbortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  return new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'aborted')
}

class SlowAbortableAdapter extends LlmAdapter {
  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    await new Promise<void>((resolve, reject) => {
      if (request.signal?.aborted) {
        reject(toAbortError(request.signal))
        return
      }
      const onAbort = () => { reject(toAbortError(request.signal)) }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        request.signal?.removeEventListener('abort', onAbort)
        resolve()
      }, 2000)
      timer.unref()
    })
    yield { type: 'text-delta', index: 0, text: '{"text":"late diary","moodLabel":"平静"}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class QuickDiaryAdapter extends LlmAdapter {
  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: '{"text":"安静整理了今天的思绪与记忆。","moodLabel":"平和"}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanupDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  closeAllCompanionCoreDbs()
  vi.restoreAllMocks()
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('companion turn preemption, auto-dream hygiene, and relationship summary', () => {
  it('preempts an in-flight idle-started scheduled silent generation immediately when user turn/start fires', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-b3-preempt-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const ctx = new Context()
    const lifetime = new AbortController()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    const unregisterAdapter = ctx.llm.registerAdapter(['mock'], new SlowAbortableAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-preempt'), { provider: 'mock', model: 'mock' })
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)

    const running = bridge.generateSilently('diary', '2026-11-20', lifetime.signal, {
      preferredAgent: agent,
      scheduled: true,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    agent.session.append('turn/start', { turn: 1 })
    await expect(running).rejects.toThrow(/让出后台静默生成|abort/u)

    bridge.dispose()
    store.dispose()
    lifetime.abort()
    unregisterAdapter()
    await ctx.fiber.dispose()
  })

  it('triggers Auto-Dream consolidation when passive cues are empty but needsHygieneConsolidation returns true', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-b3-hygiene-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const ctx = new Context()
    const lifetime = new AbortController()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { sameProviderSiblings: { mock: ['*'] } })
    const unregisterAdapter = ctx.llm.registerAdapter(['mock'], new QuickDiaryAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-hygiene'), { provider: 'mock', model: 'mock' })

    const dreamCalls: string[] = []
    const provideFn: unknown = Reflect.get(ctx, 'provide')
    if (typeof provideFn === 'function') {
      Reflect.apply(provideFn, ctx, ['agentDefaultModel', {
        currentSelection: () => ({ provider: 'mock', model: 'mock' }),
      }])
      Reflect.apply(provideFn, ctx, ['avenloMemoryConsolidate', {
        hasUnconsolidatedCues: () => false,
        needsHygieneConsolidation: () => true,
        consolidateDream: async (sid: string) => {
          dreamCalls.push(sid)
          return { committed: [], drafts: [] }
        },
      }])
    }

    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const scheduler = new CompanionLifeScheduler(ctx, store, bridge, lifetime.signal)
    const night = new Date(2026, 10, 21, 23, 15, 0).getTime()
    vi.spyOn(Date, 'now').mockReturnValue(night)
    await scheduler.trigger('diary', night)
    await new Promise(resolve => setTimeout(resolve, 260))

    expect(dreamCalls).toEqual([agent.session.id])

    await scheduler.dispose()
    bridge.dispose()
    store.dispose()
    lifetime.abort()
    unregisterAdapter()
    await ctx.fiber.dispose()
  })

  it('credits sharedMemoryCount in computeRelationshipSummary without altering zero-memory baseline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-comp-b3-rel-'))
    cleanupDirs.push(dir)
    const store = await CompanionStore.open(join(dir, 'avenlo-core.sqlite'))
    const now = new Date(2026, 10, 21, 12, 0, 0).getTime()
    const body = store.bodyOverview('2026-11', '2026-11-21', now)
    const life = store.lifeOverview('2026-11-21')

    const base = computeRelationshipSummary({ body, life, now })
    const withMemories = computeRelationshipSummary({ body, life, now, sharedMemoryCount: 10 })
    expect(withMemories.score).toBe(base.score + 8)
    expect(withMemories.milestones.find(m => m.id === 'first-meeting')?.achieved).toBe(true)

    store.dispose()
  })
})
