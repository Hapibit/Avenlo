/** Real automatic/manual compaction and AgentLoop request-admission regression. */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import { expect, it } from 'vitest'

const OLD_VALUE = 'stale-old-runtime-value-8f2a'
const NEW_VALUE = 'stale-new-runtime-value-4b71'

function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    .join('\n')
}

function runtimeMessages(request: GenerateOptions): readonly RequestMessage[] {
  return request.messages.filter(message => message.source?.kind === 'runtime-context')
}

function messageText(message: RequestMessage): string {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

class CompactionAdapter extends LlmAdapter {
  readonly conversation: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 2048 } })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const last = options.messages.at(-1)
    const summarizing = last?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine')) === true
    if (summarizing) this.summaries.push(options)
    else this.conversation.push(options)
    if (!summarizing && this.conversation.length === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('work-call'), name: 'work', arguments: '{}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      const text = summarizing ? 'Earlier work completed.' : 'TASK COMPLETE'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

/** Text-only adapter; keeps each turn to exactly one conversation request. */
class TextOnlyAdapter extends LlmAdapter {
  readonly conversation: GenerateOptions[] = []
  readonly summaries: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 2048 } })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const last = options.messages.at(-1)
    const summarizing = last?.content.some(block => block.type === 'text' && block.text.includes('acting as a compaction engine')) === true
    if (summarizing) this.summaries.push(options)
    else this.conversation.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: summarizing ? 'Earlier work completed.' : 'acknowledged' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('omits stale runtime-context snapshots from the summarizer input and the next request', async () => {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    const adapter = new TextOnlyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    let state = OLD_VALUE
    ctx.systemPrompt.context({ name: 'test-runtime-state', order: 5, required: true, text: () => state })
    const compact = new BasicCompaction(ctx, { auto: false, maxTokens: 32 })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('compaction-runtime-context'), { provider: 'mock', model: 'mock' })
    const send = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }

    await send(`first ordinary message ${'history '.repeat(40)}`)
    state = NEW_VALUE
    await send(`second ordinary message ${'history '.repeat(40)}`)
    state = ''
    await send(`third ordinary message ${'history '.repeat(40)}`)

    const snapshots = agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    expect(snapshots).toHaveLength(3)
    const snapshotTexts = snapshots.map(event => event.type === 'user/message'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      : '')
    expect(snapshotTexts[0]).toContain(OLD_VALUE)
    expect(snapshotTexts[1]).toContain(NEW_VALUE)
    expect(snapshotTexts[2]).toContain('none')
    const originalSeqs = snapshots.map(event => event.seq)

    const result = await compact.compactNow(agent, new AbortController().signal)
    expect(result).not.toBeNull()
    // Range selection still shadows the snapshots; only the summarizer input omits them.
    expect(result?.shadowedSeqs).toContain(originalSeqs[0])

    await send(`post-compaction message ${'history '.repeat(40)}`)

    // The summarizer condensed ordinary history without replaying any runtime snapshot.
    expect(adapter.summaries).toHaveLength(1)
    const summaryRequest = adapter.summaries[0]!
    expect(summaryRequest.messages.some(message => message.source?.kind === 'runtime-context')).toBe(false)
    const summarized = requestText(summaryRequest)
    expect(summarized).toContain('first ordinary message')
    expect(summarized).not.toContain(OLD_VALUE)
    expect(summarized).not.toContain(NEW_VALUE)

    // The next model request carries only the fresh/current snapshot.
    const request = adapter.conversation.at(-1)!
    expect(runtimeMessages(request)).toHaveLength(1)
    expect(messageText(runtimeMessages(request)[0]!)).toContain('none')
    const body = requestText(request)
    expect(body).not.toContain(OLD_VALUE)
    expect(body).not.toContain(NEW_VALUE)

    // Compaction filtered the summarizer input; the logged snapshots stay untouched.
    const logged = agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    const loggedTexts = logged.map(event => event.type === 'user/message'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      : '')
    expect(loggedTexts.slice(0, 3)).toEqual(snapshotTexts)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('retains required cwd in the first request after proactive compaction with optional context disabled', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-compaction-admission-')))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, {
      workingDirectory: true, systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    const adapter = new CompactionAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'work', description: 'Do work.', parameters: {}, async execute() { return [{ type: 'text', text: 'work done' }] },
    }))
    await ctx.plugin(BasicCompaction, {
      auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 20, maxTokens: 32, compactionRetries: 0,
    })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('compaction-admission'), { provider: 'mock', model: 'mock' }, { cwd: root })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Old context evidence. '.repeat(700) + 'Do work once, then finish.' }], source: { kind: 'user' },
    }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const summary = events.find(event => event.type === 'compaction/summary')
    const snapshots = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    expect(summary?.data.shadowedSeqs).toContain(snapshots[0]?.seq)
    expect(snapshots).toHaveLength(2)
    expect(adapter.summaries).toHaveLength(1)
    expect(adapter.conversation).toHaveLength(2)
    for (const request of adapter.conversation) {
      expect(request.messages.some(message => message.role === 'user' && message.source?.kind === 'runtime-context'
        && message.content.some(block => block.type === 'text' && block.text.includes(JSON.stringify(root))))).toBe(true)
    }
    expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('omits avenlo-memory recall events from the summarizer input while still shadowing them', async () => {
  const RECALLED_SENTINEL = 'avenlo-recalled-memory-sentinel-7c2e'
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    const adapter = new TextOnlyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const compact = new BasicCompaction(ctx, { auto: false, maxTokens: 32 })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('compaction-memory-recall'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `<recalled_memory>${RECALLED_SENTINEL}</recalled_memory>` }],
      source: { kind: 'avenlo-memory', form: 'recall', sessionId: agent.session.id } as never,
    }))
    await agent.whenIdle()

    for (const label of ['first', 'second', 'third']) {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `${label} ordinary history ${'context '.repeat(40)}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()
    }

    const recalled = agent.session.snapshotEvents()
      .find(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-memory')
    expect(recalled).toBeDefined()

    const result = await compact.compactNow(agent, new AbortController().signal)
    expect(result).not.toBeNull()
    if (recalled !== undefined) {
      expect(result?.shadowedSeqs).toContain(recalled.seq)
    }

    expect(adapter.summaries).toHaveLength(1)
    const summaryRequest = adapter.summaries[0]
    expect(summaryRequest).toBeDefined()
    if (summaryRequest !== undefined) {
      expect(requestText(summaryRequest)).not.toContain(RECALLED_SENTINEL)
      expect(requestText(summaryRequest)).toContain('first ordinary history')
      expect(summaryRequest.messages.some(message => (message.source as { readonly kind?: string } | undefined)?.kind === 'avenlo-memory')).toBe(false)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

it('omits avenlo-memory notice events from the summarizer input while still shadowing them', async () => {
  const NOTICE_SENTINEL = 'avenlo-notice-memory-sentinel-9d4a'
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    const adapter = new TextOnlyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const compact = new BasicCompaction(ctx, { auto: false, maxTokens: 32 })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('compaction-memory-notice'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `<memory_invalidation>${NOTICE_SENTINEL}</memory_invalidation>` }],
      source: { kind: 'avenlo-memory', form: 'notice', summary: 'root core memory delta' } as never,
    }))
    await agent.whenIdle()

    for (const label of ['first', 'second', 'third']) {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `${label} ordinary history ${'context '.repeat(40)}` }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()
    }

    const notice = agent.session.snapshotEvents()
      .find(event => event.type === 'user/message' && event.data.source.kind === 'avenlo-memory')
    expect(notice).toBeDefined()

    const result = await compact.compactNow(agent, new AbortController().signal)
    expect(result).not.toBeNull()
    if (notice !== undefined) {
      expect(result?.shadowedSeqs).toContain(notice.seq)
    }

    expect(adapter.summaries).toHaveLength(1)
    const summaryRequest = adapter.summaries[0]
    expect(summaryRequest).toBeDefined()
    if (summaryRequest !== undefined) {
      expect(requestText(summaryRequest)).not.toContain(NOTICE_SENTINEL)
      expect(requestText(summaryRequest)).toContain('first ordinary history')
      expect(summaryRequest.messages.some(message => (message.source as { readonly kind?: string } | undefined)?.kind === 'avenlo-memory')).toBe(false)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
