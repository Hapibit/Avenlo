import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createUserMessage, LlmAdapter, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, Message, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import PluginState from '../src/index.ts'
import type { DomainHandle } from '../src/types.ts'

function runtimeMessages(request: GenerateOptions): readonly RequestMessage[] {
  return request.messages.filter(message => message.source?.kind === 'runtime-context')
}

/** Raw text blocks of every message, without JSON escaping, for stale-value scans. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    .join('\n')
}

function runtimeText(request: GenerateOptions): string {
  const message = runtimeMessages(request).at(-1)
  return message?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}

/** 只替换外部模型；压缩、计量、裁剪、Session 和 Loop 均使用官方实现。 */
class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []
  readonly positions: unknown[] = []
  /** Session-derived messages sampled at each non-summary request boundary. */
  readonly derived: Message[][] = []
  overflowNext = false
  onSummary: (() => void | Promise<void>) | undefined
  position: (() => unknown) | undefined
  derivedAtRequest: (() => Message[]) | undefined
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
      this.derived.push(this.derivedAtRequest?.() ?? [])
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
  adapter.derivedAtRequest = () => agent.session.deriveMessages()
  const send = async (message = 'continue') => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  return { ctx, agent, adapter, handle, send, provider, loop }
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
    for (const request of h.adapter.requests) expect(runtimeMessages(request)).toHaveLength(1)
    expect(requestText(h.adapter.requests[1]!)).toContain('"current":"first"')
    expect(requestText(h.adapter.requests[2]!)).toContain('"current":"second"')
    expect(requestText(h.adapter.requests[2]!)).not.toContain('"current":"first"')
    expect(h.handle.read()).toEqual({ current: 'second' })
  } finally { await h.ctx.fiber.dispose() }
})

it('sends only the refreshed snapshot after a same-step retry', async () => {
  const h = await harness()
  try {
    await h.send()
    h.ctx.on('agent/request-error', () => {
      h.handle.write({ current: 'second' })
      return Promise.resolve({ kind: 'retry' } as const)
    })
    h.adapter.overflowNext = true
    await h.send()
    expect(h.adapter.requests).toHaveLength(3)
    expect(h.adapter.positions.slice(1)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    expect(runtimeMessages(h.adapter.requests[1]!)).toHaveLength(1)
    expect(runtimeMessages(h.adapter.requests[2]!)).toHaveLength(1)
    expect(requestText(h.adapter.requests[2]!)).toContain('"current":"second"')
    expect(requestText(h.adapter.requests[2]!)).not.toContain('"current":"first"')
  } finally { await h.ctx.fiber.dispose() }
})

it('sends only the latest runtime-context snapshot after update and clear', async () => {
  const h = await harness()
  try {
    await h.send()
    h.handle.write({ current: 'second' })
    await h.send()
    h.handle.clear()
    await h.send()
    for (const request of h.adapter.requests) expect(runtimeMessages(request)).toHaveLength(1)
    const updated = h.adapter.requests[1]!
    expect(requestText(updated)).toContain('"current":"second"')
    expect(requestText(updated)).not.toContain('"current":"first"')
    const request = h.adapter.requests[2]!
    expect(requestText(request)).not.toContain('"current":"first"')
    expect(requestText(request)).not.toContain('"current":"second"')
    expect(runtimeText(request)).toContain('none')
    expect(h.handle.read()).toBeUndefined()
  } finally { await h.ctx.fiber.dispose() }
})

it('keeps only the newest snapshot when several domains change independently', async () => {
  const h = await harness()
  try {
    let beta!: DomainHandle
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      beta = owner.pluginState.register('beta')
      beta.write({ global: 'yes' })
    } })
    await h.send()
    h.handle.write({ current: 'second' })
    await h.send()
    await h.send()
    const request = h.adapter.requests.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(1)
    const body = requestText(request)
    expect(body).toContain('"current":"second"')
    expect(body).toContain('"global":"yes"')
    expect(body).not.toContain('"current":"first"')
  } finally { await h.ctx.fiber.dispose() }
})

it('does not filter user-authored text that matches the current snapshot', async () => {
  const h = await harness()
  try {
    await h.send()
    h.handle.clear()
    await h.send()
    const cleared = runtimeText(h.adapter.requests.at(-1)!)
    expect(cleared).toContain('none')
    await h.send(cleared)
    const request = h.adapter.requests.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(1)
    const matches = request.messages.filter(message => message.content.some(block => block.type === 'text' && block.text === cleared))
    expect(matches.map(message => message.source?.kind).sort()).toEqual(['runtime-context', 'user'])
  } finally { await h.ctx.fiber.dispose() }
})

it('preserves derived order and message identity apart from removed stale snapshots', async () => {
  const h = await harness()
  try {
    await h.send()
    h.handle.write({ current: 'second' })
    await h.send()
    const request = h.adapter.requests.at(-1)!
    const derived = h.adapter.derived.at(-1)!
    expect(derived.filter(message => message.source?.kind === 'runtime-context')).toHaveLength(2)
    const latest = derived.findLastIndex(message => message.source?.kind === 'runtime-context')
    const expected = derived.filter((message, index) => message.source?.kind !== 'runtime-context' || index === latest)
    expect(expected[0]?.role).toBe('system')
    expect(request.messages).toHaveLength(expected.length)
    expect(request.messages.length).toBeLessThan(derived.length)
    for (const [index, message] of expected.entries()) expect(request.messages[index]).toBe(message)
  } finally { await h.ctx.fiber.dispose() }
})

it('does not carry a parent session snapshot into a fork child request', async () => {
  const h = await harness()
  const childId = SessionId('runtime-state-child')
  try {
    let childState!: DomainHandle
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      childState = owner.pluginState.register('beta', { scope: { kind: 'session', id: childId } })
      childState.write({ child: 'own' })
    } })
    await h.send()
    expect(requestText(h.adapter.requests.at(-1)!)).not.toContain('"child":"own"')
    const events = h.agent.session.snapshotEvents()
    const boundary = events.at(-1)!.seq
    await h.ctx.agents.create({
      sessionId: childId,
      seed: buildForkSeed(events, boundary),
      inheritedEventCount: SessionLogOffset(boundary + 1),
      meta: { parentSession: h.agent.id, isSeeded: true },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const child = h.ctx.agents.get(childId)!
    child.followup(createUserMessage({ content: [{ type: 'text', text: 'child' }], source: { kind: 'user' } }))
    await child.whenIdle()
    const request = h.adapter.requests.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(1)
    const body = requestText(request)
    expect(body).toContain('"child":"own"')
    expect(body).not.toContain('"current":"first"')
    expect(body).not.toContain('"domain":"alpha"')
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
      expect(runtimeMessages(request)).toHaveLength(1)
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
    expect(runtimeMessages(h.adapter.requests[0]!)).toHaveLength(1)
    expect(runtimeMessages(h.adapter.requests[1]!)).toHaveLength(1)
    expect(runtimeMessages(h.adapter.requests[2]!)).toHaveLength(1)
    expect(runtimeText(h.adapter.requests[1]!)).toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[2]!)).not.toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[2]!)).toContain('none')
    expect(requestText(h.adapter.requests[2]!)).not.toContain('<current_plugin_state>')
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
    for (const request of h.adapter.requests) expect(runtimeMessages(request)).toHaveLength(1)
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
    expect(runtimeMessages(h.adapter.requests.at(-1)!)).toHaveLength(1)
  } finally { await h.ctx.fiber.dispose() }
})
