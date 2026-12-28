import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memoryPlugin from '../src/index.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs } from '../src/core-db.ts'

class ToolCallAdapter extends LlmAdapter {
  pending: { readonly name: string; readonly args: Record<string, string | number | boolean> } | undefined

  override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    const call = this.pending
    this.pending = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: ToolCallId(`routing-${Date.now()}-${Math.random()}`), name: call.name, arguments: JSON.stringify(call.args) },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void> | void)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  closeAllCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    closeStoreBudgetLedger(dir)
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-mem-routing-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function createMemoryHarness(questionChoice = '取消') {
  const home = await mkdtemp(join(tmpdir(), 'avenlo-mem-routing-'))
  tempDirs.push(home)
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(question => ({ id: question.id, selected: [questionChoice] })),
  }))
  await ctx.plugin(memoryPlugin)
  const adapter = new ToolCallAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('mem-routing-root'), { provider: 'mock', model: 'mock' })
  const sendRemember = async (text: string) => {
    const seqBefore = agent.session.seq
    adapter.pending = {
      name: 'avenlo_memory_remember',
      args: { category: 'user_fact', text, detail: '测试原话', nature: 'reported' },
    }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `rpc-${seqBefore}` },
    }))
    await agent.whenIdle()
    const toolEvent = agent.session.snapshotEvents().findLast(event => event.seq > seqBefore && event.type === 'tool/result')
    expect(toolEvent?.type).toBe('tool/result')
    if (toolEvent?.type !== 'tool/result') throw new Error('missing tool/result')
    expect(toolEvent.data.message.isError).not.toBe(true)
    const raw = toolEvent.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
    return JSON.parse(raw) as { state?: string; cancelled?: boolean; routingHint?: string }
  }
  return { agent, sendRemember }
}

describe('memory tool negative boundaries and companion routingHint', () => {
  it('declares bidirectional negative boundaries on remember, correct, and search', async () => {
    const { agent } = await createMemoryHarness()
    const rememberDesc = agent.ctx.tools.get('avenlo_memory_remember', agent)?.description ?? ''
    const correctDesc = agent.ctx.tools.get('avenlo_memory_correct', agent)?.description ?? ''
    const searchDesc = agent.ctx.tools.get('avenlo_memory_search', agent)?.description ?? ''
    for (const desc of [rememberDesc, correctDesc]) {
      expect(desc).toContain('avenlo_companion_profile_set')
      expect(desc).toContain('avenlo_companion_posture')
      expect(desc).toContain('avenlo_companion_todo')
    }
    expect(searchDesc).toContain('avenlo_kb_search')
    expect(searchDesc).toContain('grep/read')
    expect(searchDesc).toContain('session_search')
    expect(searchDesc).toContain('avenlo_companion_life')
    expect(searchDesc).toContain('avenlo_companion_todo')
  })

  it('emits non-blocking routingHint on companion rename/address/style intents and omits it on normal facts', async () => {
    const { sendRemember } = await createMemoryHarness()
    for (const text of ['以后叫我老板', '给你改名叫星澜', '说话别太啰嗦']) {
      const payload = await sendRemember(text)
      expect(['active', 'draft']).toContain(payload.state)
      expect(payload.routingHint).toContain('avenlo_companion_profile_set')
      expect(payload.routingHint).toContain('avenlo_companion_posture')
    }
    for (const text of ['我最喜欢喝冰美式', '我的名字叫张三']) {
      const payload = await sendRemember(text)
      expect(['active', 'draft']).toContain(payload.state)
      expect(payload.routingHint).toBeUndefined()
    }
  })
})
