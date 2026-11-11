import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import * as memory from '../src/index.ts'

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
  constructor(private readonly window = 1_000_000) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: this.window } })
  }
  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const summary = request.messages.at(-1)?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine')) === true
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
          yield { type: 'block-end', index: index++, block: { type: 'tool-call', id: ToolCallId(`recent-${this.requests.length}`), name: 'avenlo_recent_note', arguments: JSON.stringify({ text, sharing: 'shared', detail: '本轮已发生的协作短要点' }) } }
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
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  const provider = await ctx.plugin(memory)
  const writer = new Adapter()
  const reader = new Adapter(window)
  ctx.llm.registerAdapter(['writer'], writer)
  ctx.llm.registerAdapter(['reader'], reader)
  ctx.tools.register(defineContentToolFixture({ name: 'work', description: 'Fixture output.', parameters: {}, async execute() { return [{ type: 'text', text: 'tool-data '.repeat(300) }] } }))
  const loop = await mountAgentLoopTestHarness(ctx)
  const writerAgent = await loop.create(SessionId('recent-writer'), { provider: 'writer', model: 'mock' })
  const readerAgent = await loop.create(SessionId('recent-reader'), { provider: 'reader', model: 'mock' })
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
    await h.send(h.writerAgent, '记录首个协作要点')
    await h.send(h.readerAgent, 'older context '.repeat(1000))
    expect(runtimeText(h.reader.requests[0]!)).toContain('first-recent-event')
    const json = /<recent_memory>\n([\s\S]*?)\n<\/recent_memory>/.exec(runtimeText(h.reader.requests[0]!))?.[1]
    expect(json).toBeDefined()
    const notes = JSON.parse(json!)
    expect(notes[0]).toMatchInlineSnapshot({ id: expect.any(String), at: expect.any(String) }, `
      {
        "at": Any<String>,
        "id": Any<String>,
        "shadowedSeqs": [],
        "sharing": "shared",
        "source": {
          "detail": "本轮已发生的协作短要点",
          "nature": "reported",
          "seqs": [
            5,
          ],
          "sessionId": "recent-writer",
        },
        "text": "first-recent-event",
      }
    `)
    new BasicCompactionEngine(h.ctx, { auto: true, maxTokens: 64 })
    h.reader.overflowNext = true
    h.reader.onSummary = async () => { h.writer.note = 'second-recent-event'; await h.send(h.writerAgent, '记录新发生的协作要点') }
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
  const h = await harness(4096)
  try {
    h.writer.note = 'cross-session-short-event'
    await h.send(h.writerAgent, '记录跨入口短要点')
    h.reader.note = 'reader-note-prepared-before-shadow'
    h.reader.work = true
    new BasicCompactionEngine(h.ctx, { auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 20, maxTokens: 64, compactionRetries: 0 })
    await h.send(h.readerAgent, 'older source history '.repeat(1800))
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
    expect(JSON.stringify(head)).toContain(teaching.TEACHING_POLICY_TEXT.split('\n')[1]!)
    await h.ctx.fiber.dispose()
    const disk = JSON.parse(await readFile(join(h.root, 'avenlo', 'memory', 'recent.json'), 'utf8'))
    expect(disk.notes.find((item: { text: string }) => item.text === 'reader-note-prepared-before-shadow').shadowedSeqs.length).toBeGreaterThan(0)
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
