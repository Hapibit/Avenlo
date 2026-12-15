import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as repeatToolReminder from '../src/index.ts'

async function createAgentFixture(projectionState: Record<string, unknown>) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(repeatToolReminder, {
    tailTaskAnchor: true,
    tailAnchorStepInterval: 6,
  })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('ok')]))
  const agent = await ctx.agentLoop.create(
    SessionId(`sess-anchor-${Date.now()}-${Math.floor(Math.random() * 1e6)}`),
    { provider: 'mock', model: 'mock' },
  )
  const originalStateOf = ctx.sessionProjections.stateOf.bind(ctx.sessionProjections)
  const stubStateOf = (session: Parameters<typeof originalStateOf>[0], key: Parameters<typeof originalStateOf>[1]) => {
    if (key in projectionState) return projectionState[key]
    return originalStateOf(session, key)
  }
  ctx.sessionProjections.stateOf = stubStateOf as typeof ctx.sessionProjections.stateOf
  return { ctx, agent }
}

async function runPreStep(
  ctx: Context,
  agent: Awaited<ReturnType<Context['agentLoop']['create']>>,
  step: number,
  messages: ReturnType<typeof createUserMessage>[],
): Promise<PreStepDecision> {
  return await ctx.waterfall(
    'agent/pre-step',
    { agent, messages, turn: 1, step, signal: new AbortController().signal },
    () => Promise.resolve<PreStepDecision>({ kind: 'enter', messages }),
  )
}

describe('repeat-tool-reminder tail <task_anchor> recency recitation', () => {
  let ctx: Context | undefined

  afterEach(async () => {
    await ctx?.fiber.dispose()
    ctx = undefined
  })

  it('never fires on casual chat with no active goal, open todos, or unverified edits', async () => {
    const fixture = await createAgentFixture({})
    ctx = fixture.ctx

    const d6 = await runPreStep(ctx, fixture.agent, 6, [])
    expect(d6.kind).toBe('enter')
    if (d6.kind === 'enter') {
      expect(d6.messages).toHaveLength(0)
    }
  })

  it('appends compact <task_anchor> at tail on step interval and immediately post-compaction without mutating prefix', async () => {
    const fixture = await createAgentFixture({
      goal: {
        current: {
          goal: {
            objective: 'Ship reversible compaction spill and verify all probes',
            phase: 'active',
          },
        },
      },
      todos: [
        { content: 'Add spillDir to pruner', status: 'completed' },
        { content: 'Wire tail task anchor', status: 'in_progress' },
        { content: 'Run eval-compaction-probes', status: 'pending' },
      ],
    })
    ctx = fixture.ctx
    const { agent } = fixture

    const prefixMsg = createUserMessage({ content: [{ type: 'text', text: 'start work' }], source: { kind: 'user' } })
    const d1 = await runPreStep(ctx, agent, 1, [prefixMsg])
    expect(d1.kind === 'enter' ? d1.messages : []).toHaveLength(1)

    const d5 = await runPreStep(ctx, agent, 5, [])
    expect(d5.kind === 'enter' ? d5.messages : []).toHaveLength(0)

    const d6 = await runPreStep(ctx, agent, 6, [])
    expect(d6.kind).toBe('enter')
    if (d6.kind === 'enter') {
      expect(d6.messages).toHaveLength(1)
      const text = d6.messages[0]?.content[0]?.type === 'text' ? d6.messages[0].content[0].text : ''
      expect(text).toContain('<task_anchor>')
      expect(text).toContain('Goal (active): Ship reversible compaction spill')
      expect(text).toContain('Todos (1/3 done): [in_progress] Wire tail task anchor; [pending] Run eval-compaction-probes')
      expect(text.length).toBeLessThanOrEqual(550)
    }

    // Step 7 does not re-emit before next interval.
    const d7 = await runPreStep(ctx, agent, 7, [])
    expect(d7.kind === 'enter' ? d7.messages : []).toHaveLength(0)

    // Simulate compaction advancing session.surface.replaceGeneration: next step re-anchors immediately.
    const u1 = agent.session.append('user/message', prefixMsg, { surfaceOp: 'append' })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] })

    const d8 = await runPreStep(ctx, agent, 8, [])
    expect(d8.kind).toBe('enter')
    if (d8.kind === 'enter') {
      expect(d8.messages).toHaveLength(1)
      const text = d8.messages[0]?.content[0]?.type === 'text' ? d8.messages[0].content[0].text : ''
      expect(text).toContain('<task_anchor>')
    }
  })

  it('emits <task_anchor> on Step 1 when compaction runs inside downstream agent/pre-step (even with contextPressureMeter)', async () => {
    const ctxLocal = new Context()
    ctx = ctxLocal
    await mountAgentLoopTestDependencies(ctxLocal)
    await ctxLocal.plugin(AgentLoop, { agents: [] })
    await ctxLocal.plugin(repeatToolReminder, {
      tailTaskAnchor: true,
      tailAnchorStepInterval: 6,
      contextPressureMeter: true,
    })
    ctxLocal.provide('tokenMeter')
    ctxLocal.set('tokenMeter' as never, {
      measure: () => ({ totalTokens: 80_000 }),
    } as never)
    const adapter = new MockAdapter([textResponse('ok')])
    adapter.resolveModel = async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 100_000 },
    })
    ctxLocal.llm.registerAdapter(['mock'], adapter)

    const agent = await ctxLocal.agentLoop.create(
      SessionId(`sess-anchor-step1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`),
      { provider: 'mock', model: 'mock' },
    )
    const originalStateOf = ctxLocal.sessionProjections.stateOf.bind(ctxLocal.sessionProjections)
    ctxLocal.sessionProjections.stateOf = ((session: Parameters<typeof originalStateOf>[0], key: Parameters<typeof originalStateOf>[1]) => {
      if (key === 'goal') {
        return {
          current: {
            goal: {
              objective: 'Preserve task anchor across Step 1 compaction',
              phase: 'active',
            },
          },
        }
      }
      return originalStateOf(session, key)
    }) as typeof ctxLocal.sessionProjections.stateOf

    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })
    const u1 = agent.session.append('user/message', userMsg, { surfaceOp: 'append' })
    const seqByAgent = new WeakMap<typeof agent, typeof u1.seq>()
    seqByAgent.set(agent, u1.seq)

    // Downstream pre-step listener simulates Step 1 compaction bumping surface.replaceGeneration inside next().
    ctxLocal.on('agent/pre-step', async ({ agent: targetAgent, messages }, next) => {
      const targetSeq = seqByAgent.get(targetAgent)
      if (targetSeq !== undefined) {
        targetAgent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '<compacted-summary>step-1 checkpoint</compacted-summary>' }],
          source: { kind: 'user' },
        }), { surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq }, sourceEventSeqs: [targetSeq] })
      }
      const base = await next()
      return base.kind === 'enter' && base.messages.length === 0 ? { kind: 'enter', messages } : base
    })

    const d1 = await runPreStep(ctxLocal, agent, 1, [userMsg])
    expect(d1.kind).toBe('enter')
    if (d1.kind === 'enter') {
      const texts = d1.messages.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
      expect(texts.some(t => t.includes('<task_anchor>') && t.includes('Preserve task anchor across Step 1 compaction'))).toBe(true)
    }

    // Also verify Step 1 compaction when contextPressureMeter creates state first (request/context present)
    const agentWithWindow = await ctxLocal.agentLoop.create(
      SessionId(`sess-anchor-step1-meter-${Date.now()}-${Math.floor(Math.random() * 1e6)}`),
      { provider: 'mock', model: 'mock' },
    )
    agentWithWindow.session.append('request/context', {
      provider: 'mock',
      model: 'mock',
      contextWindow: 100_000,
    })
    const u2 = agentWithWindow.session.append('user/message', userMsg, { surfaceOp: 'append' })
    seqByAgent.set(agentWithWindow, u2.seq)
    const d1Meter = await runPreStep(ctxLocal, agentWithWindow, 1, [userMsg])
    expect(d1Meter.kind).toBe('enter')
    if (d1Meter.kind === 'enter') {
      const texts = d1Meter.messages.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
      expect(texts.some(t => t.includes('[Context Meter] 80%'))).toBe(true)
      expect(texts.some(t => t.includes('<task_anchor>') && t.includes('Preserve task anchor across Step 1 compaction'))).toBe(true)
    }
  })
})
