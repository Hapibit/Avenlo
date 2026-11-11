import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createUserMessage, LlmAdapter, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import PluginState from '../src/index.ts'
import type { DomainHandle } from '../src/types.ts'

function runtimeText(request: GenerateOptions): string {
  const message = request.messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context')
  return message?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}

/** 只替换外部模型；压缩、计量、裁剪、Session 和 Loop 均使用官方实现。 */
class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []
  readonly positions: unknown[] = []
  overflowNext = false
  onSummary: (() => void | Promise<void>) | undefined
  position: (() => unknown) | undefined
  constructor(private toolFirst = false, private window = 1_000_000) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.window } })
  }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const summary = request.messages.at(-1)?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine')) === true
    if (summary) {
      this.summaries.push(request)
      await this.onSummary?.()
      await Promise.resolve()
    } else {
      this.requests.push(request)
      this.positions.push(this.position?.())
      if (this.overflowNext) {
        this.overflowNext = false
        throw new LlmError('synthetic overflow', CONTEXT_WINDOW_EXCEEDED_CODE)
      }
      if (this.toolFirst && this.requests.length === 1) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('work-call'), name: 'work', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: summary ? 'Checkpoint without current state.' : 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function harness(toolFirst = false, window = 1_000_000, includeRuntimeContext = false) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext } })
  const provider = await ctx.plugin(PluginState)
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  const adapter = new Adapter(toolFirst, window)
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.tools.register(defineContentToolFixture({ name: 'work', description: 'Test work.', parameters: {}, async execute() {
    return [{ type: 'text', text: 'tool-data '.repeat(300) }]
  } }))
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('runtime-state'), { provider: 'mock', model: 'mock' })
  let handle!: DomainHandle
  await ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
    handle = owner.pluginState.register('alpha', { scope: { kind: 'session', id: agent.id } })
  } })
  handle.write({ current: 'first', literal: '{{unchanged}}' })
  adapter.position = () => {
    const event = agent.session.snapshotEvents().findLast(event => event.type === 'step/start')
    return event?.data
  }
  const send = async (message = 'continue') => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  return { ctx, agent, adapter, handle, send, provider }
}

function currentProjection(session: Session) {
  return session.surface.nodes.map(seq => session.eventAt(seq)).filter((event): event is SessionEvent => event !== undefined)
    .filter(event => event.type === 'system/message' || (event.type === 'user/message' && event.data.source.kind === 'runtime-context'))
}

it('refreshes the plane in two attempts of the same step after real overflow compaction', async () => {
  const h = await harness()
  try {
    await h.send('earlier context '.repeat(1000))
    new BasicCompactionEngine(h.ctx, { auto: true, maxTokens: 64 })
    h.adapter.overflowNext = true
    h.adapter.onSummary = () => h.handle.write({ current: 'second' })
    await h.send()
    expect(h.adapter.requests).toHaveLength(3)
    expect(h.adapter.summaries).toHaveLength(1)
    expect(h.adapter.positions.slice(1)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    expect(h.agent.session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(2)
    expect(runtimeText(h.adapter.requests[1]!)).toContain('"current":"first"')
    expect(runtimeText(h.adapter.requests[2]!)).toContain('"current":"second"')
    expect(h.handle.read()).toEqual({ current: 'second' })
  } finally { await h.ctx.fiber.dispose() }
})

it('reprojects a shadowed required snapshot after pressure compaction and keeps teaching at system node zero', async () => {
  const h = await harness(true, 4096)
  try {
    new BasicCompactionEngine(h.ctx, { auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 20, maxTokens: 64, compactionRetries: 0 })
    await h.send('older history '.repeat(1800))
    const events = h.agent.session.snapshotEvents()
    const summary = events.find(event => event.type === 'compaction/summary')
    const snapshots = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    expect(summary?.data.shadowedSeqs).toContain(snapshots[0]?.seq)
    expect(snapshots).toHaveLength(2)
    expect(h.adapter.summaries).toHaveLength(1)
    expect(h.adapter.requests).toHaveLength(2)
    const firstText = runtimeText(h.adapter.requests[0]!)
    expect(firstText).toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[1]!)).toBe(firstText)
    for (const request of h.adapter.requests) {
      const system = request.messages.find(message => message.role === 'system')
      expect(system?.content).toEqual([{ type: 'text', text: teaching.TEACHING_POLICY_TEXT }])
      expect(JSON.stringify(system)).not.toContain('<current_plugin_state>')
    }
    const head = h.agent.session.eventAt(h.agent.session.surface.nodes[0]!)
    expect(head?.type).toBe('system/message')
    expect(JSON.stringify(head)).toContain(teaching.TEACHING_POLICY_TEXT.split('\n')[1]!)
    expect(JSON.stringify(summary?.data.summary)).not.toContain('<current_plugin_state>')
  } finally { await h.ctx.fiber.dispose() }
})

it('clears an unloaded provider before the overflow retry instead of replaying its accepted state', async () => {
  const h = await harness(false, 1_000_000, true)
  try {
    await h.send('earlier context '.repeat(1000))
    new BasicCompactionEngine(h.ctx, { auto: true, maxTokens: 64 })
    h.adapter.overflowNext = true
    h.adapter.onSummary = async () => { await h.provider.dispose() }
    await h.send()
    expect(h.adapter.requests).toHaveLength(3)
    expect(h.adapter.positions.slice(1)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    expect(runtimeText(h.adapter.requests[1]!)).toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[2]!)).not.toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[2]!)).toContain('none')
  } finally { await h.ctx.fiber.dispose() }
})

it('reprojects current state after manual compactNow without changing the official range selector', async () => {
  const h = await harness()
  try {
    await h.send('older history '.repeat(1000))
    const compact = new BasicCompactionEngine(h.ctx, { auto: false, maxTokens: 64 })
    const result = await compact.compactNow(h.agent, new AbortController().signal)
    expect(result).not.toBeNull()
    const first = runtimeText(h.adapter.requests[0]!)
    await h.send()
    expect(runtimeText(h.adapter.requests[1]!)).toBe(first)
    expect(h.handle.read()).toEqual({ current: 'first', literal: '{{unchanged}}' })
  } finally { await h.ctx.fiber.dispose() }
})

it('prunes real tool results while preserving system/runtime text, seq and source kind', async () => {
  const h = await harness(true)
  try {
    await h.send()
    const before = structuredClone(currentProjection(h.agent.session))
    const pruner = new ToolResultPruner(h.ctx, { thresholdChars: 100, headChars: 20, tailChars: 10 })
    const result = pruner.pruneSession(h.agent.session)
    expect(result.pruned).toHaveLength(1)
    expect(currentProjection(h.agent.session)).toEqual(before)
    expect(h.handle.read()).toEqual({ current: 'first', literal: '{{unchanged}}' })
  } finally { await h.ctx.fiber.dispose() }
})
