import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CompactionId } from '../../../compaction/compaction/src/brand.ts'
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

    // Simulate real Layer-2 compaction (compaction/summary + checkpoint replacement): next step re-anchors immediately.
    const u1 = agent.session.append('user/message', prefixMsg, { surfaceOp: 'append' })
    const summaryEv = agent.session.append('compaction/summary', {
      compactionId: CompactionId('cmp-step8'),
      summary: [{ type: 'text', text: 'checkpoint' }],
      shadowedRange: { start: u1.seq, end: u1.seq },
      shadowedSeqs: [u1.seq],
      shadowedTokenCount: 1000,
      provider: 'mock',
      model: 'mock',
    })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [summaryEv.seq, u1.seq] })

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

    // Downstream pre-step listener simulates Step 1 Layer-2 compaction appending compaction/summary inside next().
    ctxLocal.on('agent/pre-step', async ({ agent: targetAgent, messages }, next) => {
      const targetSeq = seqByAgent.get(targetAgent)
      if (targetSeq !== undefined) {
        const sumEv = targetAgent.session.append('compaction/summary', {
          compactionId: CompactionId(`cmp-step1-${String(targetSeq)}`),
          summary: [{ type: 'text', text: 'step-1 checkpoint' }],
          shadowedRange: { start: targetSeq, end: targetSeq },
          shadowedSeqs: [targetSeq],
          shadowedTokenCount: 1000,
          provider: 'mock',
          model: 'mock',
        })
        targetAgent.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '<compacted-summary>step-1 checkpoint</compacted-summary>' }],
          source: { kind: 'user' },
        }), { surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq }, sourceEventSeqs: [sumEv.seq, targetSeq] })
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

  it('decouples tail <task_anchor> and [Context Meter] from Layer-1 surface.replace while firing on real Layer-2 compaction/summary', async () => {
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
      SessionId(`sess-decouple-l1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`),
      { provider: 'mock', model: 'mock' },
    )
    const originalStateOf = ctxLocal.sessionProjections.stateOf.bind(ctxLocal.sessionProjections)
    ctxLocal.sessionProjections.stateOf = ((session: Parameters<typeof originalStateOf>[0], key: Parameters<typeof originalStateOf>[1]) => {
      if (key === 'goal') {
        return { current: { goal: { objective: 'Keep Layer-1 prune silent', phase: 'active' } } }
      }
      return originalStateOf(session, key)
    }) as typeof ctxLocal.sessionProjections.stateOf

    agent.session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 100_000 })
    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } })
    const u1 = agent.session.append('user/message', userMsg, { surfaceOp: 'append' })

    // Step 1: emits [Context Meter] 80% once, no <task_anchor>.
    const d1 = await runPreStep(ctxLocal, agent, 1, [userMsg])
    expect(d1.kind).toBe('enter')
    if (d1.kind === 'enter') {
      const texts = d1.messages.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
      expect(texts.filter(t => t.includes('[Context Meter] 80%'))).toHaveLength(1)
      expect(texts.some(t => t.includes('<task_anchor>'))).toBe(false)
    }

    // Layer-1 ToolResultPruner surface.replace bumps replaceGeneration WITHOUT compaction/summary!
    const beforeReplaceGen = agent.session.surface.replaceGeneration
    const u2 = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[pruned large tool result]' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] })
    expect(agent.session.surface.replaceGeneration).toBe(beforeReplaceGen + 1)

    // Step 2 after Layer-1 replace: MUST emit neither duplicate [Context Meter] nor false post-compaction <task_anchor>!
    const d2 = await runPreStep(ctxLocal, agent, 2, [])
    expect(d2.kind).toBe('enter')
    if (d2.kind === 'enter') {
      expect(d2.messages).toHaveLength(0)
    }

    // Real Layer-2 compaction emits compaction/summary + checkpoint replacement.
    const summaryEv = agent.session.append('compaction/summary', {
      compactionId: CompactionId('cmp-real-1'),
      summary: [{ type: 'text', text: 'checkpoint summary' }],
      shadowedRange: { start: u2.seq, end: u2.seq },
      shadowedSeqs: [u2.seq],
      shadowedTokenCount: 10_000,
      provider: 'mock',
      model: 'mock',
    })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u2.seq, endSeq: u2.seq }, sourceEventSeqs: [summaryEv.seq, u2.seq] })

    // Step 3 after real Layer-2 compaction/summary: MUST emit BOTH refreshed [Context Meter] AND post-compaction <task_anchor>!
    const d3 = await runPreStep(ctxLocal, agent, 3, [])
    expect(d3.kind).toBe('enter')
    if (d3.kind === 'enter') {
      const texts = d3.messages.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
      expect(texts.filter(t => t.includes('[Context Meter] 80%'))).toHaveLength(1)
      expect(texts.some(t => t.includes('<task_anchor>') && t.includes('Keep Layer-1 prune silent'))).toBe(true)
    }

    // Step 4: neither notice repeats without another compaction/summary.
    const d4 = await runPreStep(ctxLocal, agent, 4, [])
    expect(d4.kind === 'enter' ? d4.messages : []).toHaveLength(0)

    // Seeded/existing compaction/summary before first pre-step does NOT false-fire on Step 1.
    const seededAgent = await ctxLocal.agentLoop.create(
      SessionId(`sess-seeded-cmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`),
      { provider: 'mock', model: 'mock' },
    )
    const s0 = seededAgent.session.append('user/message', userMsg, { surfaceOp: 'append' })
    seededAgent.session.append('compaction/summary', {
      compactionId: CompactionId('cmp-preexisting'),
      summary: [{ type: 'text', text: 'historical summary' }],
      shadowedRange: { start: s0.seq, end: s0.seq },
      shadowedSeqs: [s0.seq],
      shadowedTokenCount: 5_000,
      provider: 'mock',
      model: 'mock',
    })
    const seededStep1 = await runPreStep(ctxLocal, seededAgent, 1, [userMsg])
    expect(seededStep1.kind).toBe('enter')
    if (seededStep1.kind === 'enter') {
      const texts = seededStep1.messages.map(m => m.content.map(b => b.type === 'text' ? b.text : '').join(''))
      expect(texts.some(t => t.includes('<task_anchor>'))).toBe(false)
    }
  })
})
