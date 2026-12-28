import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { createUserMessage, LlmAdapter, LlmError, CONTEXT_WINDOW_EXCEEDED_CODE, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { MAX_FALLBACK_OBSERVED_EVENTS } from '../src/index-prestep-helpers.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { createChatRootAgent, executeSingleTool } from './memory-test-helpers.ts'

const runtimeText = (request: GenerateOptions) => {
  const message = request.messages.findLast(item => item.role === 'user' && item.source?.kind === 'runtime-context')
  return message?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
}

/** 只模拟外部模型；近期写入经正式产品工具，计量/压缩/Loop 使用真实实现。 */
class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []
  readonly positions: unknown[] = []
  note: string | undefined
  work = false
  overflowNext = false
  onSummary: (() => Promise<void>) | undefined
  position: (() => unknown) | undefined
  sourceSeq: (() => number | undefined) | undefined
  constructor(private readonly window = 1_000_000) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.window } })
  }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const summary = request.purpose === 'compaction'
      || request.messages.at(-1)?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine')) === true
    if (summary) {
      this.summaries.push(request)
      await this.onSummary?.()
    } else {
      this.requests.push(request)
      this.positions.push(this.position?.())
      if (this.overflowNext) { this.overflowNext = false; throw new LlmError('synthetic overflow', CONTEXT_WINDOW_EXCEEDED_CODE) }
      if (this.note !== undefined || this.work) {
        let index = 0
        if (this.note !== undefined) {
          const text = this.note
          this.note = undefined
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'block-end', index: index++, block: { type: 'tool-call', id: ToolCallId(`recent-${this.requests.length}`), name: 'avenlo_recent_note', arguments: JSON.stringify({ text, sharing: 'shared', detail: '本轮已发生的协作短要点', source_seq: this.sourceSeq?.() }) } }
        }
        if (this.work) {
          this.work = false
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(`work-${this.requests.length}`), name: 'work', arguments: '{}' } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: summary ? 'Checkpoint with no recent-memory text.' : 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function harness(window = 1_000_000) {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-memory-loop-'))
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  ctx.systemPrompt.section({ name: 'test-policy', order: 10, text: () => 'Test policy fixture header\nTest policy fixture body' })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({ answers: request.questions.map(question => ({ id: question.id, selected: ['分享到其他会话'] })) }))
  const provider = await ctx.plugin(memory)
  const writer = new Adapter()
  const reader = new Adapter(window)
  ctx.llm.registerAdapter(['writer'], writer)
  ctx.llm.registerAdapter(['reader'], reader)
  ctx.tools.register(defineTool({
    name: 'work',
    description: 'Fixture output.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute() { return { text: 'tool-data '.repeat(300) } },
  }))
  await mountAgentLoopTestHarness(ctx)
  const writerAgent = await createChatRootAgent(ctx, SessionId('recent-writer'), { provider: 'writer', model: 'mock' })
  const readerAgent = await createChatRootAgent(ctx, SessionId('recent-reader'), { provider: 'reader', model: 'mock', maxTokens: 256 })
  writer.sourceSeq = () => writerAgent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')?.seq
  reader.sourceSeq = () => readerAgent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')?.seq
  reader.position = () => readerAgent.session.snapshotEvents().findLast(event => event.type === 'step/start')?.data
  const send = async (agent: Agent, text = '继续') => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  }
  const cleanup = async () => {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-loop-')) throw new Error('unexpected cleanup path')
    await rm(root, { recursive: true, force: true })
  }
  return { root, ctx, writer, reader, writerAgent, readerAgent, provider, send, cleanup }
}

it('refreshes a cross-session short event between two attempts of the same step after overflow', async () => {
  const h = await harness()
  try {
    h.writer.note = 'first-recent-event'
    await h.send(h.writerAgent, '记录首个协作要点。first-recent-event')
    await h.send(h.readerAgent, 'older context '.repeat(1000))
    expect(runtimeText(h.reader.requests[0]!)).toContain('first-recent-event')
    const json = /<recent_memory>\n([\s\S]*?)\n<\/recent_memory>/.exec(runtimeText(h.reader.requests[0]!))?.[1]
    expect(json).toBeDefined()
    const notes: unknown = JSON.parse(json!)
    if (!Array.isArray(notes)) throw new Error('expected recent note array')
    const entries: unknown[] = notes
    const [note] = entries
    const stringValue: unknown = expect.any(String)
    expect(note).toMatchInlineSnapshot({ at: stringValue }, `
      {
        "at": Any<String>,
        "text": "first-recent-event",
      }
    `)
    expect(json).not.toContain('sessionId')
    expect(json).not.toContain('shadowedSeqs')
    expect(json).not.toContain('"source"')
    await h.ctx.plugin(BasicCompactionEngine, { auto: true, maxTokens: 64 })
    h.reader.overflowNext = true
    h.reader.onSummary = async () => { h.writer.note = 'second-recent-event'; await h.send(h.writerAgent, '记录新发生的协作要点。second-recent-event') }
    await h.send(h.readerAgent)
    expect(h.reader.summaries).toHaveLength(1)
    expect(h.reader.positions.slice(1)).toEqual([{ turn: 2, step: 1 }, { turn: 2, step: 1 }])
    expect(runtimeText(h.reader.requests[1]!)).not.toContain('second-recent-event')
    expect(runtimeText(h.reader.requests[2]!)).toContain('second-recent-event')
    for (const request of h.reader.requests) expect(JSON.stringify(request.messages.find(item => item.role === 'system'))).not.toContain('<recent_memory>')
    const assembly = await h.ctx.systemPrompt.assemble()
    expect(assembly.contexts.find(item => item.name === 'avenlo-memory:recent')?.text ?? '').toBe('')
  } finally { await h.cleanup() }
})

it('reprojects shadowed required recent context and releases prepared same-session notes after real pressure compaction', async () => {
  const h = await harness(16_384)
  try {
    h.writer.note = 'cross-session-short-event'
    await h.send(h.writerAgent, '记录跨入口短要点。cross-session-short-event')
    h.reader.note = 'reader-note-prepared-before-shadow'
    h.reader.work = true
    await h.ctx.plugin(BasicCompactionEngine, {
      auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 20, quoteTokens: 0, maxTokens: 64,
    })
    await h.send(h.readerAgent, 'older source history '.repeat(1400) + '。reader-note-prepared-before-shadow')
    await h.send(h.readerAgent, '继续')
    const events = h.readerAgent.session.snapshotEvents()
    const summary = events.find(event => event.type === 'compaction/summary')
    const snapshots = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    expect(summary?.data.shadowedSeqs).toContain(snapshots[0]?.seq)
    expect(runtimeText(h.reader.requests[0]!)).toContain('cross-session-short-event')
    expect(runtimeText(h.reader.requests.at(-1)!)).toContain('cross-session-short-event')
    expect(runtimeText(h.reader.requests.at(-1)!)).toContain('reader-note-prepared-before-shadow')
    expect(JSON.stringify(summary?.data.summary)).not.toContain('<recent_memory>')
    const head = h.readerAgent.session.eventAt(h.readerAgent.session.surface.nodes[0]!)
    expect(head?.type).toBe('system/message')
    expect(JSON.stringify(head)).toContain('Test policy fixture body')
    await h.ctx.fiber.dispose()
    const disk = readCoreMemoryDoc(join(h.root, 'avenlo')).recent
    const note = disk.notes.find(item => item.text === 'reader-note-prepared-before-shadow')
    expect(note?.shadowedSeqs.length).toBeGreaterThan(0)
  } finally { await h.cleanup() }
})

it('removes the provider and agent-scoped tools on unload without changing core retirement behavior', async () => {
  const h = await harness()
  try {
    expect(h.writerAgent.ctx.tools.get('avenlo_recent_note', h.writerAgent)).toBeDefined()
    await h.provider.dispose()
    expect(h.writerAgent.ctx.tools.get('avenlo_recent_note', h.writerAgent)).toBeUndefined()
    await h.send(h.readerAgent)
    expect(runtimeText(h.reader.requests.at(-1)!)).not.toContain('<recent_memory>')
  } finally { await h.cleanup() }
})

it('caps fallback liveObservedEvents at 2000 fail-closed, skips buffering when sessionQuery is present, and avoids whole-DB clone on no-op settle', async () => {
  const h = await harness()
  try {
    // 1. Over 2000 events without sessionQuery triggers fail-closed source check instead of unbounded buffering
    const overflowHandle = await h.ctx.agents.create({
      sessionId: SessionId('overflow-fallback-root'),
      agentOptions: { provider: 'writer', model: 'mock' },
    })
    const rememberTool = overflowHandle.agent.ctx.tools.get('avenlo_memory_remember', overflowHandle.agent)
    expect(rememberTool).toBeDefined()
    for (let i = 0; i < MAX_FALLBACK_OBSERVED_EVENTS + 5; i += 1) {
      overflowHandle.agent.session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: i === 1 ? '请记住我的偏好编号 1' : `会话普通记录编号 ${i}` }],
        }),
        { surfaceOp: 'append' },
      )
    }
    const overflowResult = await executeSingleTool(h.ctx, {
      name: 'avenlo_memory_remember',
      callId: ToolCallId('overflow-rem-1'),
      arguments: { category: 'user_fact', nature: 'reported', text: '偏好编号 1', detail: '测试封顶' },
      agent: overflowHandle.agent,
      signal: new AbortController().signal,
    })
    expect(overflowResult.isError).toBe(true)
    const errText = overflowResult.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
    expect(errText).toMatch(/来源记录不完整/)

    // Disposing the session cleans up its mirrored state and pending compaction shadows
    await overflowHandle.dispose()

    // 2. Mounting sessionQuery bypasses liveObservedEvents and delegates directly to observeSession
    let observeCalls = 0
    h.ctx.provide('sessionQuery', {
      observeSession: async (sessionId: SessionId) => {
        observeCalls += 1
        const liveSession = h.ctx.sessions.get(sessionId)
        return {
          source: 'live' as const,
          data: { readEvents: async () => liveSession?.snapshotEvents() ?? [] },
          inheritedEventCount: liveSession?.inheritedEventCount ?? 0,
          [Symbol.dispose]() {},
        }
      },
    } as never)
    const queriedHandle = await h.ctx.agents.create({
      sessionId: SessionId('queried-root'),
      agentOptions: { provider: 'writer', model: 'mock' },
    })
    queriedHandle.agent.session.append('turn/start', { turn: 1 })
    const msgSeq = queriedHandle.agent.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user', rpcId: 'queried-rpc-1' },
        content: [{ type: 'text', text: '我平时喝乌龙茶' }],
      }),
      { surfaceOp: 'append' },
    )
    queriedHandle.agent.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('queried-rem-1'),
      name: 'avenlo_memory_remember',
      arguments: '{}',
    })
    const okResult = await executeSingleTool(h.ctx, {
      name: 'avenlo_memory_remember',
      callId: ToolCallId('queried-rem-1'),
      arguments: { category: 'user_fact', nature: 'reported', text: '我平时喝乌龙茶', detail: '用户原话', source_seq: msgSeq.seq },
      agent: queriedHandle.agent,
      signal: new AbortController().signal,
    })
    expect(okResult.isError, JSON.stringify(okResult)).toBe(false)
    expect(observeCalls).toBeGreaterThan(0)
    await queriedHandle.dispose()

    // 3. settleExpirations performs zero structuredClone calls when no active records are expired
    const { MemoryStore } = await import('../src/store.ts')
    const isolatedDir = await mkdtemp(join(tmpdir(), 'avenlo-memory-noclone-'))
    try {
      const store = await MemoryStore.open(isolatedDir)
      try {
        await store.remember(
          {
            category: 'user_fact',
            text: '长期有效事实：使用 TypeScript strict 模式',
            source: { sessionId: SessionId('s1'), seqs: [1], detail: '单测', nature: 'reported' },
          },
          { sessionId: SessionId('s1') },
        )
        const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
        try {
          await store.settleExpirations({ sessionId: SessionId('s1') })
          expect(cloneSpy).not.toHaveBeenCalled()
        } finally {
          cloneSpy.mockRestore()
        }
      } finally {
        store.close()
      }
    } finally {
      await rm(isolatedDir, { recursive: true, force: true })
    }
  } finally {
    await h.cleanup()
  }
}, 15_000)
