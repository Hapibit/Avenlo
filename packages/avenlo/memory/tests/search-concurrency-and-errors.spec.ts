import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { MemoryStore } from '../src/store.ts'
import { createChatRootAgent, executeSingleTool, getOwnerMemoryUi } from './memory-test-helpers.ts'

class IdleAdapter extends LlmAdapter {
  override async * stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-memory-conc-'))
  cleanup.push(async () => {
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep + 'avenlo-memory-conc-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(root, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', root)
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', async request => ({
    answers: request.questions.map(question => ({ id: question.id, selected: ['批准'] })),
  }))
  await ctx.plugin(memory)
  ctx.llm.registerAdapter(['mock'], new IdleAdapter())
  await mountAgentLoopTestHarness(ctx)
  const agent = await createChatRootAgent(ctx, SessionId('memory-conc-root'), { provider: 'mock', model: 'mock' })
  const sendUser = async (text: string) => {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `rpc-${agent.session.seq}` },
    }))
    await agent.whenIdle()
    return agent.session.snapshotEvents().findLast(
      event => event.type === 'user/message' && event.data.source.kind === 'user',
    )!.seq
  }
  const callTool = (name: string, args: object, idSuffix = '1') => executeSingleTool(ctx, {
    name,
    callId: ToolCallId(`call-${name}-${idSuffix}`),
    arguments: args,
    agent,
    signal: new AbortController().signal,
  })
  const reopen = () => MemoryStore.open(join(root, 'avenlo'))
  return { ctx, agent, sendUser, callTool, reopen }
}

describe('avenlo_memory_search concurrency safety', () => {
  it('marks avenlo_memory_search as concurrency-safe and serializes concurrent usage persistence without lost updates', async () => {
    const h = await createFixture()
    const searchTool = h.agent.ctx.tools.get('avenlo_memory_search', h.agent)
    expect(searchTool).toBeDefined()
    expect(typeof searchTool?.isConcurrencySafe).toBe('function')
    expect(searchTool?.isConcurrencySafe?.({ query: '乌龙茶' })).toBe(true)

    const ui = getOwnerMemoryUi(h.ctx)
    const saved = await ui.remember(
      h.agent,
      '我平时喜欢喝乌龙茶',
      'user_fact',
      undefined,
      undefined,
      new AbortController().signal,
    )
    expect(saved).toHaveProperty('state', 'active')

    const concurrency = 6
    const results = await Promise.all(
      Array.from({ length: concurrency }, (_, index) =>
        h.callTool('avenlo_memory_search', { query: '乌龙茶', limit: 5 }, `search-${index}`)),
    )

    for (const outcome of results) {
      expect(outcome.isError).toBe(false)
      expect(JSON.stringify(outcome.content)).toContain('乌龙茶')
    }

    const persisted = (await h.reopen()).listApproved({ sessionId: h.agent.session.id })
    expect(persisted).toHaveLength(1)
    expect(persisted[0]?.useCount).toBe(concurrency)
  })
})

describe('avenlo_memory_remember and avenlo_memory_correct self-healing errors', () => {
  it('provides actionable next-step hints while preserving existing error prefixes and source_refs format', async () => {
    const h = await createFixture()
    const seq1 = await h.sendUser('我平时用 pnpm 管理依赖')
    await h.sendUser('今天天气不错')

    // 0. schema 守卫：avenlo_memory_correct 不暴露互斥的 merge 参数，avenlo_memory_remember 保留 merge
    const rememberParams = h.agent.ctx.tools.get('avenlo_memory_remember', h.agent)?.parameters as { properties?: Record<string, unknown> } | undefined
    const correctParams = h.agent.ctx.tools.get('avenlo_memory_correct', h.agent)?.parameters as { properties?: Record<string, unknown> } | undefined
    expect(rememberParams?.properties).toHaveProperty('merge')
    expect(correctParams?.properties).not.toHaveProperty('merge')

    // 1. 多条用户输入省略 source_seq：保留 source_refs=... 并给出下一步建议
    const missingSeq = await h.callTool('avenlo_memory_remember', {
      category: 'user_fact',
      text: '我平时用 pnpm 管理依赖',
      detail: '用户原话',
      nature: 'reported',
    }, 'missing-seq')
    const missingSeqText = JSON.stringify(missingSeq.content)
    expect(missingSeq.isError).toBe(true)
    expect(missingSeqText).toContain('source_refs=')
    expect(missingSeqText).toContain('source_seq')

    // 2. 无效 source_seq：提示核对真实用户消息 seq
    const invalidSeq = await h.callTool('avenlo_memory_remember', {
      category: 'user_fact',
      text: '我平时用 pnpm 管理依赖',
      detail: '用户原话',
      nature: 'reported',
      source_seq: 9999,
    }, 'invalid-seq')
    const invalidSeqText = JSON.stringify(invalidSeq.content)
    expect(invalidSeq.isError).toBe(true)
    expect(invalidSeqText).toContain('memory: source_seq 必须指向当前会话的真实用户输入。')
    expect(invalidSeqText).toContain('下一步建议')

    // 3. correct 缺少 replaces：第一层 JSON Schema 即拦下缺少必填字段 replaces，空白 replaces 仍由运行时给出建议
    const missingReplaces = await h.callTool('avenlo_memory_correct', {
      category: 'user_fact',
      text: '我平时用 pnpm 管理依赖',
      detail: '用户原话',
      nature: 'reported',
      source_seq: seq1,
    }, 'missing-replaces')
    const missingReplacesText = JSON.stringify(missingReplaces.content)
    expect(missingReplaces.isError).toBe(true)
    expect(missingReplacesText).toContain('replaces')

    const blankReplaces = await h.callTool('avenlo_memory_correct', {
      category: 'user_fact',
      text: '我平时用 pnpm 管理依赖',
      detail: '用户原话',
      nature: 'reported',
      source_seq: seq1,
      replaces: '   ',
    }, 'blank-replaces')
    const blankReplacesText = JSON.stringify(blankReplaces.content)
    expect(blankReplaces.isError).toBe(true)
    expect(blankReplacesText).toContain('memory: correct requires replaces')
    expect(blankReplacesText).toContain('avenlo_memory_search')

    // 4. correct 传入不存在的 replaces id：提示更正目标无效或不可见并建议先调用 avenlo_memory_search
    const unknownReplaces = await h.callTool('avenlo_memory_correct', {
      category: 'user_fact',
      text: '我平时用 pnpm 管理依赖',
      detail: '用户原话',
      nature: 'reported',
      source_seq: seq1,
      replaces: 'non-existent-id',
    }, 'unknown-replaces')
    const unknownReplacesText = JSON.stringify(unknownReplaces.content)
    expect(unknownReplaces.isError).toBe(true)
    expect(unknownReplacesText).toContain('memory: 更正目标无效或不可见。')
    expect(unknownReplacesText).toContain('avenlo_memory_search')

    // 5. 拒写拦截：保留原拒写提示并明确建议停止写入、勿重试
    const deniedSeq = await h.sendUser('不要记住我喜欢喝美式咖啡')
    const deniedWrite = await h.callTool('avenlo_memory_remember', {
      category: 'user_fact',
      text: '我喜欢喝美式咖啡',
      detail: '用户原话',
      nature: 'reported',
      source_seq: deniedSeq,
    }, 'denied-write')
    const deniedWriteText = JSON.stringify(deniedWrite.content)
    expect(deniedWrite.isError).toBe(true)
    expect(deniedWriteText).toContain('memory: 用户要求取消或不要记，未写入任何草稿或事实。')
    expect(deniedWriteText).toContain('下一步建议')
  })
})
