import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memoryPlugin from '../src/index.ts'
import { resolvePreStepAbstainScore } from '../src/index-prestep-helpers.ts'
import { hasPersonalFactRecallEvidence, personalFactRecallKeywords } from '../src/personal-fact-query.ts'
import { MemoryStore } from '../src/store.ts'
import { detectPersonalFactQuery, evaluateEpistemicRecallState } from '../src/tombstone-abstention.ts'
import type { MemoryView } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

class ReplyAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '你叫小王。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '你叫小王。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

const PERSONAL_FACT_CASES: readonly { readonly fact: string; readonly queries: readonly string[] }[] = [
  { fact: '用户希望被称呼为小王', queries: ['我叫什么名字', '我叫什么', '我的名字是什么', '怎么称呼我', '你叫我什么'] },
  { fact: '用户昵称：小王', queries: ['我叫什么名字', '我的名字是什么'] },
  { fact: '我的名字叫张三', queries: ['我叫什么', '你叫我什么'] },
  { fact: '以后叫我老板', queries: ['我叫什么名字', '你叫我什么'] },
  { fact: '用户叫小王', queries: ['我叫什么名字', '我的名字是什么'] },
  { fact: '我最喜欢喝冰美式', queries: ['我喜欢什么', '我爱喝什么'] },
  { fact: '我住在上海', queries: ['我住在哪里', '我家在哪', '我在哪座城市'] },
  { fact: '现居杭州西湖区', queries: ['我住在哪里'] },
  { fact: '用户偏好喝美式咖啡', queries: ['我喜欢什么'] },
]

describe('personal fact question recall (P0-1)', () => {
  it('recalls saved personal facts by natural-language questions in the default lexical mode', async () => {
    for (const { fact, queries } of PERSONAL_FACT_CASES) {
      const dir = await makeTempDir('avenlo-personal-fact-recall-')
      const store = await MemoryStore.open(dir)
      cleanups.push(async () => { store.close() })
      const sid = SessionId(`sess-personal-fact-${String(queries.length)}`)
      const view: MemoryView = { sessionId: sid }
      const saved = await store.remember({
        category: 'user_fact',
        text: fact,
        scope: { kind: 'global' },
        source: { sessionId: SessionId('seed-personal-fact'), seqs: [1], detail: 'seed', nature: 'reported' },
      }, view)
      expect(saved.state).toBe('active')

      for (const query of queries) {
        expect(personalFactRecallKeywords(query).length, `expected intent keywords for "${query}"`).toBeGreaterThan(0)
        const searchHits = store.search(query, undefined, 5, view)
        expect(searchHits.map(record => record.text), `search "${query}" -> ${fact}`).toContain(fact)
        const recall = await store.recallDetailed(query, view, undefined, 5)
        expect(recall.records.map(record => record.text), `recall "${query}" -> ${fact}`).toContain(fact)
        const recalled = await store.renderRecalledContextAsyncDetailed(
          sid, new Set(), query, view, undefined, 3, undefined, undefined, undefined, new Set(),
        )
        expect(recalled.ids.length, `pre-step lexical recall "${query}" -> ${fact}`).toBeGreaterThan(0)
        expect(recalled.text).toContain(fact)
        expect(hasPersonalFactRecallEvidence(fact, query)).toBe(true)
        const gate = evaluateEpistemicRecallState(
          query,
          [saved.record!],
          [],
          resolvePreStepAbstainScore(recalled, { personalFactEvidence: hasPersonalFactRecallEvidence(fact, query) }),
        )
        expect(gate.status, `epistemic gate "${query}" -> ${fact}`).toBe('GROUNDED_HIGH')
      }
    }
  })

  it('keeps LOW_EVIDENCE_ABSTAIN semantics when the store has no matching personal fact', async () => {
    const dir = await makeTempDir('avenlo-personal-fact-empty-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('sess-personal-fact-empty')
    const view: MemoryView = { sessionId: sid }

    for (const query of ['我叫什么名字', '我叫什么', '我的名字是什么', '怎么称呼我', '你叫我什么']) {
      expect(detectPersonalFactQuery(query), `detectPersonalFactQuery("${query}")`).toBe(true)
      expect(store.search(query, undefined, 5, view)).toEqual([])
      const recall = await store.recallDetailed(query, view, undefined, 5)
      expect(recall.records).toEqual([])
      const recalled = await store.renderRecalledContextAsyncDetailed(
        sid, new Set(), query, view, undefined, 3, undefined, undefined, undefined, new Set(),
      )
      expect(recalled.ids).toEqual([])
      const gate = evaluateEpistemicRecallState(query, [], [], resolvePreStepAbstainScore(recalled))
      expect(gate.status, `empty store gate "${query}"`).toBe('LOW_EVIDENCE_ABSTAIN')
      expect(gate.guidance).toContain('没有记录')
    }

    // An unrelated personal fact must not be surfaced as the answer, and the gate still abstains.
    await store.remember({
      category: 'user_fact',
      text: '我最喜欢喝冰美式',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('seed-unrelated'), seqs: [1], detail: 'seed', nature: 'reported' },
    }, view)
    const recalled = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), '我叫什么名字', view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(recalled.ids).toEqual([])
    expect(recalled.text).not.toContain('冰美式')
    expect(evaluateEpistemicRecallState('我叫什么名字', [], [], resolvePreStepAbstainScore(recalled)).status)
      .toBe('LOW_EVIDENCE_ABSTAIN')

    // Declarative personal statements are not questions and must not trigger personal-fact abstention.
    for (const statement of ['我喜欢用 TypeScript 写代码', '我的名字叫张三', '你叫我小王吧', '我住在上海', '这个项目偏好什么包管理器']) {
      expect(personalFactRecallKeywords(statement), `statement keywords "${statement}"`).toEqual([])
      expect(detectPersonalFactQuery(statement), `statement detection "${statement}"`).toBe(false)
    }
  })

  it('pre-step delivers the saved personal fact without <memory_evidence_gap>, while an empty store still abstains', async () => {
    const home = await makeTempDir('avenlo-personal-fact-prestep-')
    vi.stubEnv('DSH_HOME', home)
    const sid = SessionId('sess-personal-fact-prestep')
    const fact = '用户希望被称呼为小王'
    const seedStore = await MemoryStore.open(join(home, 'avenlo'))
    try {
      const saved = await seedStore.remember({
        category: 'user_fact',
        text: fact,
        scope: { kind: 'global' },
        source: { sessionId: SessionId('prior-seed'), seqs: [1], detail: 'seed', nature: 'reported' },
      }, { sessionId: SessionId('prior-seed') })
      expect(saved.state).toBe('active')
    } finally {
      seedStore.close()
    }

    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })

    for (const text of ['我叫什么名字？', '你平时怎么称呼我？']) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const request = adapter.requests.at(-1)
      expect(request, `expected request for "${text}"`).toBeDefined()
      if (request === undefined) continue
      const injected = request.messages
        .filter(message => message.source?.kind === 'avenlo-memory')
        .flatMap(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])))
        .join('\n')
      expect(injected, `no evidence gap after core fact for "${text}"`).not.toContain('<memory_evidence_gap>')
      const allText = JSON.stringify(request.messages)
      expect(allText, `core/recalled fact visible for "${text}"`).toContain(fact)
    }

    // Empty store keeps the abstain instruction on the same question shape.
    const emptyHome = await makeTempDir('avenlo-personal-fact-prestep-empty-')
    vi.stubEnv('DSH_HOME', emptyHome)
    const emptyCtx = new Context()
    cleanups.push(async () => { await emptyCtx.fiber.dispose() })
    await mountAgentLoopTestDependencies(emptyCtx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await emptyCtx.plugin(TokenMeter)
    await emptyCtx.plugin(UserQuestions)
    await emptyCtx.plugin(memoryPlugin)
    const emptyAdapter = new ReplyAdapter()
    emptyCtx.llm.registerAdapter(['mock'], emptyAdapter)
    const emptyLoop = await mountAgentLoopTestHarness(emptyCtx)
    const emptyAgent = await emptyLoop.create(SessionId('sess-personal-fact-empty-prestep'), { provider: 'mock', model: 'mock' })
    emptyAgent.followup(createUserMessage({ content: [{ type: 'text', text: '我叫什么名字？' }], source: { kind: 'user' } }))
    await emptyAgent.whenIdle()
    const emptyRequest = emptyAdapter.requests.at(-1)
    expect(emptyRequest).toBeDefined()
    const emptyInjected = emptyRequest === undefined ? '' : emptyRequest.messages
      .filter(message => message.source?.kind === 'avenlo-memory')
      .flatMap(message => message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])))
      .join('\n')
    expect(emptyInjected).toContain('<memory_evidence_gap>')
    expect(emptyInjected).not.toContain('<recalled_memory>')
  })
})
