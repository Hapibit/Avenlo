import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createUserMessage, LlmAdapter, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, Message, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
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
    const summary = request.messages.at(-1)?.content.some(block => block.type === 'text' && block.text.includes('CONTEXT CHECKPOINT COMPACTION')) === true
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

async function harness(toolFirst = false, window = 1_000_000, includeRuntimeContext = true) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext } })
  const provider = await ctx.plugin(PluginState)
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
    h.adapter.onSummary = () => { h.handle.write({ current: 'second' }) }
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

it('appends the refreshed snapshot while preserving the prior prefix after a same-step retry', async () => {
  const h = await harness()
  try {
    await h.send()
    h.ctx.on('agent/request-finish', (payload, next) => {
      if (payload.reason.kind !== 'error') return next()
      h.handle.write({ current: 'second' })
      return Promise.resolve({ kind: 'retry' } as const)
    })
    h.adapter.overflowNext = true
    await h.send()
    expect(h.adapter.requests).toHaveLength(3)
    expect(h.adapter.positions.slice(1)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    expect(runtimeMessages(h.adapter.requests[1]!)).toHaveLength(1)
    expect(runtimeMessages(h.adapter.requests[2]!)).toHaveLength(2)
    expect(h.adapter.requests[2]!.messages.slice(0, h.adapter.requests[1]!.messages.length)).toEqual(
      h.adapter.requests[1]!.messages,
    )
    expect(runtimeText(h.adapter.requests[2]!)).toContain('"current":"second"')
    expect(runtimeText(h.adapter.requests[2]!)).not.toContain('"current":"first"')
  } finally { await h.ctx.fiber.dispose() }
})

it('appends updated and cleared runtime-context snapshots while preserving prior prefixes', async () => {
  const h = await harness()
  try {
    await h.send()
    h.handle.write({ current: 'second' })
    await h.send()
    h.handle.clear()
    await h.send()
    const first = h.adapter.requests[0]!
    const updated = h.adapter.requests[1]!
    const request = h.adapter.requests[2]!
    expect(runtimeMessages(first)).toHaveLength(1)
    expect(runtimeMessages(updated)).toHaveLength(2)
    expect(updated.messages.slice(0, first.messages.length)).toEqual(first.messages)
    expect(runtimeText(updated)).toContain('"current":"second"')
    expect(runtimeText(updated)).not.toContain('"current":"first"')
    expect(runtimeMessages(request)).toHaveLength(3)
    expect(request.messages.slice(0, updated.messages.length)).toEqual(updated.messages)
    expect(runtimeText(request)).not.toContain('"current":"first"')
    expect(runtimeText(request)).not.toContain('"current":"second"')
    expect(runtimeText(request)).toContain('none')
    expect(h.handle.read()).toBeUndefined()
  } finally { await h.ctx.fiber.dispose() }
})

it('appends a new snapshot with all active domains when one changes while preserving prior prefixes', async () => {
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
    const [first, second, request] = h.adapter.requests
    expect(second!.messages.slice(0, first!.messages.length)).toEqual(first!.messages)
    expect(request!.messages.slice(0, second!.messages.length)).toEqual(second!.messages)
    expect(runtimeMessages(request!)).toHaveLength(2)
    const latest = runtimeText(request!)
    expect(latest).toContain('"current":"second"')
    expect(latest).toContain('"global":"yes"')
    expect(latest).not.toContain('"current":"first"')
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
    expect(runtimeMessages(request)).toHaveLength(2)
    expect(runtimeText(request)).toBe(cleared)
    const matches = request.messages.filter(message => message.content.some(block => block.type === 'text' && block.text === cleared))
    expect(matches.map(message => message.source?.kind).sort()).toEqual(['runtime-context', 'user'])
  } finally { await h.ctx.fiber.dispose() }
})

it('preserves derived order, message identity, and prior request prefix across snapshot updates', async () => {
  const h = await harness()
  try {
    await h.send()
    h.handle.write({ current: 'second' })
    await h.send()
    const prior = h.adapter.requests.at(-2)!
    const request = h.adapter.requests.at(-1)!
    const derived = h.adapter.derived.at(-1)!
    expect(derived.filter(message => message.source?.kind === 'runtime-context')).toHaveLength(2)
    expect(request.messages).toHaveLength(derived.length)
    expect(request.messages.slice(0, prior.messages.length)).toEqual(prior.messages)
    for (const [index, message] of derived.entries()) expect(request.messages[index]).toBe(message)
  } finally { await h.ctx.fiber.dispose() }
})

it('does not project parent session domains or post-fork updates into a user-forked root snapshot', async () => {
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
    const childData = await h.ctx.sessionData.create(
      buildSessionHeader(childId, { parentSession: h.agent.id, isSeeded: true }),
      { seed: buildForkSeed(events, boundary), inheritedEventCount: SessionLogOffset(boundary + 1) },
    )
    const { agent: child } = await h.ctx.agents.createFromData(childData, {
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    h.handle.write({ current: 'post-fork-parent-update' })
    child.followup(createUserMessage({ content: [{ type: 'text', text: 'child' }], source: { kind: 'user' } }))
    await child.whenIdle()
    const request = h.adapter.requests.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(2)
    const ownSnapshot = runtimeText(request)
    expect(ownSnapshot).toContain('"child":"own"')
    expect(ownSnapshot).not.toContain('"current":"first"')
    expect(ownSnapshot).not.toContain('"domain":"alpha"')
    expect(requestText(request)).not.toContain('post-fork-parent-update')
  } finally { await h.ctx.fiber.dispose() }
})

it('isolates default session domains from fresh/fork/grandchild subagents while projecting inheritToSubagents domains', async () => {
  const h = await harness()
  const spawnedId = SessionId('runtime-state-spawned')
  const forkedId = SessionId('runtime-state-subagent-fork')
  const grandchildId = SessionId('runtime-state-grandchild')
  try {
    let policy!: DomainHandle
    let globalDomain!: DomainHandle
    let spawnedOwn!: DomainHandle
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      policy = owner.pluginState.register('policy', {
        scope: { kind: 'session', id: h.agent.id },
        inheritToSubagents: true,
      })
      policy.write({ rule: 'protected-core' })
      globalDomain = owner.pluginState.register('global-shared')
      globalDomain.write({ persona: 'shared' })
      spawnedOwn = owner.pluginState.register('child-local', {
        scope: { kind: 'session', id: spawnedId },
      })
      spawnedOwn.write({ local: 'spawned-only' })
    } })

    await h.send()
    const rootRuntime = runtimeText(h.adapter.requests.at(-1)!)
    expect(rootRuntime).toContain('"domain":"alpha"')
    expect(rootRuntime).toContain('"domain":"policy"')
    expect(rootRuntime).toContain('"domain":"global-shared"')

    const sendChild = async (childId: SessionId, label: string, expectedRuntimeCount = 1) => {
      const child = h.ctx.agents.get(childId)!
      child.followup(createUserMessage({ content: [{ type: 'text', text: label }], source: { kind: 'user' } }))
      await child.whenIdle()
      expect(child.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
      const request = h.adapter.requests.at(-1)!
      expect(runtimeMessages(request)).toHaveLength(expectedRuntimeCount)
      return { runtime: runtimeText(request), fullText: requestText(request) }
    }

    await h.ctx.agents.create({
      sessionId: spawnedId,
      meta: { parentSession: h.agent.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const events = h.agent.session.snapshotEvents()
    const boundary = events.at(-1)!.seq
    const forkedData = await h.ctx.sessionData.create(
      buildSessionHeader(forkedId, { parentSession: h.agent.id, isSeeded: true, origin: 'subagent' }),
      { seed: buildForkSeed(events, boundary), inheritedEventCount: SessionLogOffset(boundary + 1) },
    )
    await h.ctx.agents.createFromData(forkedData, {
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await h.ctx.agents.create({
      sessionId: grandchildId,
      meta: { parentSession: spawnedId, origin: 'subagent', delegationDepth: 2 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    h.handle.write({ current: 'parent-live-update' })

    const spawnedResult = await sendChild(spawnedId, 'spawned', 1)
    expect(spawnedResult.runtime).toContain('<current_plugin_state>')
    expect(spawnedResult.runtime).toContain('"domain":"policy"')
    expect(spawnedResult.runtime).toContain('"rule":"protected-core"')
    expect(spawnedResult.runtime).toContain('"domain":"global-shared"')
    expect(spawnedResult.runtime).toContain('"domain":"child-local"')
    expect(spawnedResult.runtime).not.toContain('"domain":"alpha"')
    expect(spawnedResult.fullText).not.toContain('parent-live-update')

    const forkedResult = await sendChild(forkedId, 'subagent-fork', 1)
    expect(forkedResult.runtime).toContain('<current_plugin_state>')
    expect(forkedResult.runtime).toContain('"domain":"policy"')
    expect(forkedResult.runtime).toContain('"rule":"protected-core"')
    expect(forkedResult.runtime).toContain('"domain":"global-shared"')
    expect(forkedResult.runtime).not.toContain('"domain":"alpha"')
    expect(forkedResult.runtime).not.toContain('"current":"first"')
    expect(forkedResult.fullText).not.toContain('"domain":"alpha"')
    expect(forkedResult.fullText).not.toContain('"current":"first"')
    expect(forkedResult.fullText).not.toContain('parent-live-update')

    const grandchildResult = await sendChild(grandchildId, 'grandchild', 1)
    expect(grandchildResult.runtime).toContain('<current_plugin_state>')
    expect(grandchildResult.runtime).toContain('"domain":"policy"')
    expect(grandchildResult.runtime).toContain('"rule":"protected-core"')
    expect(grandchildResult.runtime).toContain('"domain":"global-shared"')
    expect(grandchildResult.runtime).not.toContain('"domain":"alpha"')
    expect(grandchildResult.fullText).not.toContain('parent-live-update')
    expect(grandchildResult.runtime).not.toContain('"domain":"child-local"')
  } finally { await h.ctx.fiber.dispose() }
})

it('walks evicted intermediate subagent parents through session header lineage without looping', async () => {
  const h = await harness()
  const intermediateId = SessionId('runtime-state-evicted-parent')
  const grandchildId = SessionId('runtime-state-cold-grandchild')
  const loopAId = SessionId('runtime-state-loop-a')
  const loopBId = SessionId('runtime-state-loop-b')
  try {
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      owner.pluginState.register('policy', {
        scope: { kind: 'session', id: h.agent.id },
        inheritToSubagents: true,
      }).write({ rule: 'inherited-policy' })
    } })
    const intermediateData = await h.ctx.sessionData.create(
      buildSessionHeader(intermediateId, { parentSession: h.agent.id, origin: 'subagent' }),
    )
    const intermediateSession = h.ctx.sessions.prepare(intermediateData, { mode: 'create' })
    h.ctx.sessions.enter(intermediateSession)
    await h.ctx.agents.create({
      sessionId: grandchildId,
      meta: { parentSession: intermediateId, origin: 'subagent', delegationDepth: 2 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const grandchild = h.ctx.agents.get(grandchildId)!
    grandchild.followup(createUserMessage({ content: [{ type: 'text', text: 'cold-grandchild' }], source: { kind: 'user' } }))
    await grandchild.whenIdle()
    expect(grandchild.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    const grandchildRequest = h.adapter.requests.at(-1)!
    expect(runtimeMessages(grandchildRequest)).toHaveLength(1)
    const grandchildRuntime = runtimeText(grandchildRequest)
    expect(grandchildRuntime).toContain('<current_plugin_state>')
    expect(grandchildRuntime).toContain('"domain":"policy"')
    expect(grandchildRuntime).toContain('"rule":"inherited-policy"')
    expect(grandchildRuntime).not.toContain('"domain":"alpha"')

    const loopBData = await h.ctx.sessionData.create(
      buildSessionHeader(loopBId, { parentSession: loopAId, origin: 'subagent' }),
    )
    const loopBSession = h.ctx.sessions.prepare(loopBData, { mode: 'create' })
    h.ctx.sessions.enter(loopBSession)
    await h.ctx.agents.create({
      sessionId: loopAId,
      meta: { parentSession: loopBId, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const loopA = h.ctx.agents.get(loopAId)!
    loopA.followup(createUserMessage({ content: [{ type: 'text', text: 'cyclic' }], source: { kind: 'user' } }))
    await loopA.whenIdle()
    expect(loopA.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    const loopRequest = h.adapter.requests.at(-1)!
    expect(runtimeMessages(loopRequest)).toHaveLength(0)
    expect(requestText(loopRequest)).not.toContain('"domain":"policy"')
    expect(requestText(loopRequest)).not.toContain('"domain":"alpha"')
  } finally { await h.ctx.fiber.dispose() }
})

it('does not leak original root session state to a subagent spawned from a user-forked root', async () => {
  const h = await harness()
  const forkRootId = SessionId('runtime-state-user-fork-root')
  const forkChildId = SessionId('runtime-state-user-fork-child')
  try {
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      owner.pluginState.register('root-policy', {
        scope: { kind: 'session', id: h.agent.id },
        inheritToSubagents: true,
      }).write({ rule: 'original-root-only' })
    } })
    await h.send()
    const events = h.agent.session.snapshotEvents()
    const boundary = events.at(-1)!.seq
    const forkRootData = await h.ctx.sessionData.create(
      buildSessionHeader(forkRootId, { parentSession: h.agent.id, isSeeded: true }),
      { seed: buildForkSeed(events, boundary), inheritedEventCount: SessionLogOffset(boundary + 1) },
    )
    await h.ctx.agents.createFromData(forkRootData, {
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await h.ctx.plugin({ inject: ['pluginState'], apply(owner: Context) {
      owner.pluginState.register('beta', {
        scope: { kind: 'session', id: forkRootId },
        inheritToSubagents: true,
      }).write({ forked: 'own' })
      owner.pluginState.register('fork-live', {
        scope: { kind: 'session', id: forkRootId },
      }).write({ transient: 'root-only' })
    } })
    await h.ctx.agents.create({
      sessionId: forkChildId,
      meta: { parentSession: forkRootId, origin: 'subagent', delegationDepth: 1 },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const forkChild = h.ctx.agents.get(forkChildId)!
    forkChild.followup(createUserMessage({ content: [{ type: 'text', text: 'fork-subagent' }], source: { kind: 'user' } }))
    await forkChild.whenIdle()
    expect(forkChild.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    const request = h.adapter.requests.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(1)
    const runtime = runtimeText(request)
    expect(runtime).toContain('"domain":"beta"')
    expect(runtime).toContain('"forked":"own"')
    expect(runtime).not.toContain('"domain":"fork-live"')
    expect(runtime).not.toContain('"domain":"root-policy"')
    expect(runtime).not.toContain('"domain":"alpha"')
    expect(runtime).not.toContain('"current":"first"')
  } finally { await h.ctx.fiber.dispose() }
})

it('reprojects a shadowed snapshot after pressure compaction', async () => {
  const h = await harness(true, 4096)
  try {
    new BasicCompactionEngine(h.ctx, {
      auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 20, maxTokens: 64,
    })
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
    const secondText = runtimeText(h.adapter.requests[1]!)
    expect(secondText).toContain('It replaces earlier versions of this context')
    expect(secondText).toContain('<current_plugin_state>\n[{"domain":"alpha","scope":{"kind":"session","id":"runtime-state"},"value":{"current":"first","literal":"{{unchanged}}"}}]\n</current_plugin_state>')
    for (const request of h.adapter.requests) {
      expect(runtimeMessages(request)).toHaveLength(1)
      const system = request.messages.find(message => message.role === 'system')
      expect(system).toBeUndefined()
    }
    expect(JSON.stringify(summary?.data.summary)).not.toContain('<current_plugin_state>')
  } finally { await h.ctx.fiber.dispose() }
})

it('drops an unloaded provider entry on the same-step overflow retry without duplicating the cleared snapshot on the next turn', async () => {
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
    // `refreshContext()` tracks registered provider names per assembly, so the disposed provider
    // drops on the same-step retry (emitting `none` after compaction shadows the prior snapshot),
    // and the next turn's fresh `assemble()` reuses that single cleared snapshot.
    expect(runtimeText(h.adapter.requests[2]!)).not.toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[2]!)).toContain('none')
    await h.send('after-unload')
    expect(runtimeMessages(h.adapter.requests[3]!)).toHaveLength(1)
    expect(runtimeText(h.adapter.requests[3]!)).not.toContain('<current_plugin_state>')
    expect(runtimeText(h.adapter.requests[3]!)).toContain('none')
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
    expect(first).toContain('<current_plugin_state>')
    const afterCompact = runtimeText(h.adapter.requests[1]!)
    expect(afterCompact).toContain('It replaces earlier versions of this context')
    expect(afterCompact).toContain('<current_plugin_state>\n[{"domain":"alpha","scope":{"kind":"session","id":"runtime-state"},"value":{"current":"first","literal":"{{unchanged}}"}}]\n</current_plugin_state>')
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
