import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as memory from '../src/index.ts'
import { inferRecallQueryDomain } from '../src/retrieval-harness.ts'
import { MemoryStore } from '../src/store.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

class SubstantiveReplyAdapter extends LlmAdapter {
  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield {
      type: 'block-end',
      index: 0,
      block: {
        type: 'text',
        text: '好的，我记得你喜欢手冲浅烘耶加雪菲咖啡，规划阶段只做只读分析，不修改磁盘。',
      },
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('Real Web runtime closure: preset-isolated Plan Mode, 3-domain MemoHarness, and Health UI flaky procedures', () => {
  it('blocks SQLite retrieval feedback writes when Plan Mode is isolated inside agentPresets.serviceFor(agent, "planMode")', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-preset-plan-'))
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)

    const memDir = join(root, 'avenlo', 'memory')
    const seedStore = await MemoryStore.open(memDir)
    await seedStore.remember({
      text: '周末早上喜欢手冲浅烘耶加雪菲咖啡',
      category: 'user_fact',
      domain: 'daily',
      kind: 'profile',
      topic: '咖啡',
      tags: ['耶加雪菲', '咖啡'],
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'seed-plan-1', nature: 'reported', detail: 'owner' },
    }, { sessionId: SessionId('seed-plan-sess') })
    seedStore.close()

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    // Host plane has NO `planMode` service (mirrors Web `plan-mode: disabled: true`),
    // only preset-isolated lookup via `agentPresets.serviceFor(agent, 'planMode')`.
    ctx.provide('agentPresets')
    ctx.set('agentPresets' as never, {
      serviceFor: (_agent: unknown, name: string) => (name === 'planMode'
        ? { isRestricted: () => true }
        : undefined),
    } as never)
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new SubstantiveReplyAdapter())

    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('preset-plan-sess'), { provider: 'mock', model: 'mock' })
    const idlePromise = new Promise<void>((resolve) => {
      const off = ctx.on('agent/status', ({ agent: target, status }) => {
        if (target === agent && status === 'idle') {
          off()
          resolve()
        }
      })
    })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '周末早上我一般喜欢喝什么咖啡？' }],
      source: { kind: 'user', rpcId: 'plan-turn-1' },
    }))
    await idlePromise

    // Re-open fresh MemoryStore from disk and prove zero retrieval feedback writes occurred in Plan Mode!
    const verifyStore = await MemoryStore.open(memDir)
    try {
      const state = verifyStore.getRetrievalHarnessState()
      expect(state.stats.helpful).toBe(0)
      expect(state.stats.unadopted ?? 0).toBe(0)
      expect(state.domainStats).toBeUndefined()
    } finally {
      verifyStore.close()
    }
  })

  it('infers all 3 domains (daily/study/project), isolates recommendedLimit per domain, and surfaces flakyProcedures in inspectHealth()', async () => {
    expect(inferRecallQueryDomain('高数微积分错题复习计划')).toBe('study')
    expect(inferRecallQueryDomain('帮我排查 TypeScript vitest 构建报错')).toBe('project')
    expect(inferRecallQueryDomain('周末早上喜欢喝什么咖啡习惯')).toBe('daily')
    expect(inferRecallQueryDomain('你好')).toBeUndefined()

    const dir = await mkdtemp(join(tmpdir(), 'avenlo-closure-store-'))
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const store = await MemoryStore.open(dir)
    try {
      const ws = WorkspaceId('ws-closure')
      const view = { sessionId: SessionId('sess-closure'), workspaceId: ws }
      const flaky = await store.remember({
        text: '每次修改样式后都直接重装 node_modules 依赖',
        category: 'shared_experience',
        domain: 'project',
        kind: 'experience',
        topic: 'deps',
        scope: { kind: 'workspace', workspaceId: ws },
        source: { kind: 'owner-ui', operationId: 'closure-1', nature: 'reported', detail: 'owner' },
      }, view)
      if (flaky.record === undefined) throw new Error('expected saved flaky record')

      // Healthy before dismissals: flakyProcedures stays omitted
      const healthyReport = store.inspectHealth(view)
      expect(healthyReport.flakyProcedures).toBeUndefined()
      expect(healthyReport.summary.flakyProceduralCount).toBeUndefined()

      // Isolate daily (noise) vs project (misses) stats without drifting retrieval knobs
      for (let i = 0; i < 4; i += 1) {
        store.recordRetrievalFeedback({ kind: 'noise_dismissed', domain: 'daily' })
      }
      for (let i = 0; i < 4; i += 1) {
        store.recordRetrievalFeedback({ kind: 'miss_followup_search', domain: 'project' })
      }
      const harnessState = store.getRetrievalHarnessState()
      expect(harnessState.domainStats?.daily?.noise).toBe(4)
      expect(harnessState.domainStats?.daily?.misses).toBe(0)
      expect(harnessState.domainStats?.project?.misses).toBe(4)
      expect(harnessState.domainStats?.project?.noise).toBe(0)
      const dailyKnobs = store.getHarnessKnobs('daily')
      const projectKnobs = store.getHarnessKnobs('project')
      expect(dailyKnobs).toEqual(projectKnobs)

      // Repeated dismissals on the procedural skill surface it in BOTH inspectHealth() and runDreamHygiene()
      for (let i = 0; i < 4; i += 1) {
        store.recordRetrievalFeedback({
          kind: 'noise_dismissed',
          domain: 'project',
          recordIds: [flaky.record.id],
        })
      }
      const updatedReport = store.inspectHealth(view)
      expect(updatedReport.summary.flakyProceduralCount).toBe(1)
      expect(updatedReport.flakyProcedures).toHaveLength(1)
      expect(updatedReport.flakyProcedures?.[0]?.id).toBe(flaky.record.id)
      expect(updatedReport.flakyProcedures?.[0]?.utilityScore).toBeLessThanOrEqual(-1.5)

      const dream = await store.runDreamHygiene({ view })
      expect(dream.flakyProceduralIds).toContain(flaky.record.id)
    } finally {
      store.close()
    }
  })
})
