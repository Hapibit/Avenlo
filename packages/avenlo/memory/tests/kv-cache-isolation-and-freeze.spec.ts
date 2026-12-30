import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { deriveMemoryBackgroundSessionId, runBoundedEphemeralLlmCall } from '../src/ephemeral-llm-call.ts'
import { enrichMemoryCardsWithModel, rerankRecallCandidates } from '../src/llm-index.ts'
import { CONSOLIDATE_INSTRUCTION, consolidateCues, PET_CONSOLIDATE_INSTRUCTION } from '../src/remote.ts'
import { MEMORY_REVIEW_INSTRUCTION } from '../src/remote-ops.ts'
import { MemoryStore } from '../src/store.ts'
import { getOwnerMemoryUi, spyEphemeralLlm } from './memory-test-helpers.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  })
  return dir
}

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 128_000 } })
  }

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '收到' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractLatestCoreBlock(req: GenerateOptions): string | undefined {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i]
    if (msg === undefined) continue
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.includes('<core_memory>')) {
        const match = /<core_memory>[\s\S]*?<\/core_memory>/u.exec(block.text)
        if (match !== null) return match[0]
      }
    }
  }
  return undefined
}

describe('KV-Cache isolation (Arch-2) and <core_memory> baseline freeze (Arch-3)', () => {
  it('isolates background LLM sessionId away from root session and separates static system prefix from dynamic user payload across consolidate, review, index, rerank, and NO_ADAPTER fallback', async () => {
    const home = await makeTempDir('avenlo-bg-cache-iso-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSessionId = SessionId('main-chat-root-001')
    const agent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(() => { store.close() })

    const r1 = await store.remember({
      category: 'user_fact',
      text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
      source: { sessionId: rootSessionId, seqs: [1], detail: 'user', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: rootSessionId })
    const r2 = await store.remember({
      category: 'user_fact',
      text: '写后端接口统一使用严格 TypeScript 类型校验',
      source: { sessionId: rootSessionId, seqs: [2], detail: 'user', nature: 'reported' },
      scope: { kind: 'global' },
    }, { sessionId: rootSessionId })
    if (r1.record === undefined || r2.record === undefined) throw new Error('expected seeded records')

    const ev = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时习惯周五晚上打羽毛球' }],
      source: { kind: 'user', rpcId: 'bg-iso-1' },
    }), { surfaceOp: 'append' })
    await store.recordUserCue(rootSessionId, ev.seq, '我平时习惯周五晚上打羽毛球')
    const petCue = await store.recordEphemeralCue({
      petId: 'kiki',
      userText: '我平时习惯周五下午复盘缓存指标',
      replyText: '好呀记下啦',
    }, sig)
    expect(petCue).toBeDefined()
    await store.idle()

    const ephSpy = spyEphemeralLlm(ctx, async ({ system, prompt }) => {
      if (system?.includes('离线记忆索引构建器') === true) {
        return JSON.stringify([{ id: r1.record!.id, summary: '咖啡偏好', aliases: ['pour-over'], tags: ['coffee'] }])
      }
      if (system?.includes('语义精排器') === true) {
        return '[2, 1]'
      }
      if (system === MEMORY_REVIEW_INSTRUCTION) {
        return '- 无'
      }
      void prompt
      return '[]'
    })

    // 1. Main consolidation -> avenlo-bg:memory:consolidate + static CONSOLIDATE_INSTRUCTION
    await consolidateCues({
      ctx,
      store,
      sessionId: rootSessionId,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    const consolidateCall = ephSpy.mock.calls.at(-1)?.[0]
    expect(consolidateCall?.sessionId).toBe(SessionId('avenlo-bg:memory:consolidate'))
    expect(consolidateCall?.sessionId).not.toBe(rootSessionId)
    expect(consolidateCall?.system).toBe(CONSOLIDATE_INSTRUCTION)
    expect(consolidateCall?.prompt).toContain('周五晚上打羽毛球')
    expect(consolidateCall?.prompt).not.toContain('你是海马体记忆巩固提取器')

    // 2. Pet consolidation -> avenlo-bg:memory:consolidate-pet + static PET_CONSOLIDATE_INSTRUCTION
    const petConsolidateRes = await consolidateCues({
      ctx,
      store,
      sessionId: 'avenlo-pet:kiki',
      trigger: 'dream',
      signal: sig,
    })
    expect(petConsolidateRes.skippedReason).toBeUndefined()
    const petConsolidateCall = ephSpy.mock.calls.at(-1)?.[0]
    expect(petConsolidateCall?.sessionId).toBe(SessionId('avenlo-bg:memory:consolidate-pet'))
    expect(petConsolidateCall?.sessionId).not.toBe(rootSessionId)
    expect(petConsolidateCall?.system).toBe(PET_CONSOLIDATE_INSTRUCTION)
    expect(petConsolidateCall?.prompt).toContain('复盘缓存指标')
    expect(petConsolidateCall?.prompt).not.toContain('你是海马体记忆巩固提取器')

    // 3. Owner review -> avenlo-bg:memory:review + static MEMORY_REVIEW_INSTRUCTION
    const reviewRes = await ui.requestReview(agent, sig)
    expect(reviewRes.text).toBe('- 无')
    const reviewCall = ephSpy.mock.calls.at(-1)?.[0]
    expect(reviewCall?.sessionId).toBe(SessionId('avenlo-bg:memory:review'))
    expect(reviewCall?.sessionId).not.toBe(rootSessionId)
    expect(reviewCall?.system).toBe(MEMORY_REVIEW_INSTRUCTION)
    expect(reviewCall?.prompt).toContain('当前可见的长期记忆：')
    expect(reviewCall?.prompt).not.toContain(MEMORY_REVIEW_INSTRUCTION)

    // 4. Offline model index enrichment -> avenlo-bg:memory:index + static system prompt
    await enrichMemoryCardsWithModel({
      ctx,
      agent,
      store,
      view: { sessionId: rootSessionId },
      signal: sig,
      maxBatch: 4,
    })
    const indexCall = ephSpy.mock.calls.at(-1)?.[0]
    expect(indexCall?.sessionId).toBe(SessionId('avenlo-bg:memory:index'))
    expect(indexCall?.sessionId).not.toBe(rootSessionId)
    expect(indexCall?.system).toContain('离线记忆索引构建器')
    expect(indexCall?.prompt).toContain(r1.record.id)
    expect(indexCall?.prompt).not.toContain('离线记忆索引构建器')

    // 5. Listwise rerank -> avenlo-bg:memory:rerank + static system prompt
    const rerankRes = await rerankRecallCandidates({
      ctx,
      agent,
      query: 'TypeScript 后端校验',
      records: [r1.record, r2.record],
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: sig,
      store,
      storeDirectory: join(home, 'avenlo'),
    })
    expect(rerankRes.rerankedBy).toBe('llm-listwise')
    const rerankCall = ephSpy.mock.calls.at(-1)?.[0]
    expect(rerankCall?.sessionId).toBe(SessionId('avenlo-bg:memory:rerank'))
    expect(rerankCall?.sessionId).not.toBe(rootSessionId)
    expect(rerankCall?.system).toContain('长期记忆语义精排器')
    expect(rerankCall?.prompt).toContain('TypeScript 后端校验')
    expect(rerankCall?.prompt).not.toContain('长期记忆语义精排器')

    // 6. NO_ADAPTER fallback stream preserves isolated sessionId & static system prompt
    vi.spyOn(ctx.llm, 'prepareCall').mockRejectedValueOnce(Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' }))
    const fallbackCalls: GenerateOptions[] = []
    vi.spyOn(ctx.llm, 'stream').mockImplementationOnce((options) => {
      fallbackCalls.push(options)
      return {
        async * [Symbol.asyncIterator]() {
          yield { type: 'text-delta' as const, index: 0, text: 'fallback-ok' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        },
      }
    })
    const fallbackRes = await runBoundedEphemeralLlmCall({
      ctx,
      agent,
      system: '静态回退规则',
      prompt: '动态回退素材',
      purpose: 'review',
      maxOutputTokens: 128,
      maxResponseChars: 512,
      timeoutMs: 5_000,
      signal: sig,
    })
    expect(fallbackRes).toEqual({ status: 'ok', text: 'fallback-ok' })
    expect(fallbackCalls[0]?.sessionId).toBe(SessionId('avenlo-bg:memory:review'))
    expect(fallbackCalls[0]?.sessionId).not.toBe(rootSessionId)
    expect(fallbackCalls[0]?.system).toBe('静态回退规则')

    // Collision guard guarantees derived ID never equals originSessionId
    expect(deriveMemoryBackgroundSessionId('review', SessionId('avenlo-bg:memory:review'))).toBe(
      SessionId('avenlo-bg:memory:review:isolated'),
    )
  })

  it('freezes avenlo-memory:recent baseline across mid-session core writes, corrections, forgets, and mutes while delivering lightweight <memory_delta> in pre-step', async () => {
    const home = await makeTempDir('avenlo-core-freeze-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('root-freeze-only'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `freeze-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }

    const base1 = await ui.remember(agent, '构建验证统一走 pnpm', 'user_fact', 'global', undefined, sig)
    const base2 = await ui.remember(agent, '默认使用双空格缩进', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in base1 || base1.record === undefined || 'cancelled' in base2 || base2.record === undefined) {
      throw new Error('expected baseline records')
    }

    // Turn 1: establishes frozen baseline
    await sendTurn('你好，开始开发')
    const req1 = adapter.requests.at(-1)!
    const frozenCore1 = extractLatestCoreBlock(req1)
    expect(frozenCore1).toBeDefined()
    expect(frozenCore1).toContain('构建验证统一走 pnpm')
    expect(frozenCore1).toContain('默认使用双空格缩进')

    // Turn 2: mid-session write + correction + forget -> ZERO avenlo-memory:recent recompute!
    const added = await ui.remember(agent, '禁止在 stdio 服务使用 console.log', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in added || added.record === undefined) throw new Error('expected added record')
    await ui.correct(agent, base2.record.id, '默认使用四空格缩进', undefined, sig)
    await ui.forget(agent, [base1.record.id], sig)

    const beforeTurn2 = agent.session.surface.nodes.length
    await sendTurn('继续')
    const req2 = adapter.requests.at(-1)!
    expect(extractLatestCoreBlock(req2)).toBe(frozenCore1)
    // Prefix of Turn 1 remains byte-for-byte identical in Turn 2!
    expect(req2.messages.slice(0, req1.messages.length)).toEqual(req1.messages)

    // Exactly ONE runtime-context event exists in the session log
    const runtimeEvents = agent.session.snapshotEvents().filter(
      ev => ev.type === 'user/message' && ev.data.source.kind === 'runtime-context',
    )
    expect(runtimeEvents).toHaveLength(1)

    // All three mid-session mutations arrived via lightweight pre-step <memory_delta>
    const turn2NewText = JSON.stringify(
      agent.session.surface.nodes.slice(beforeTurn2).map(seq => agent.session.eventAt(seq)),
    )
    expect(turn2NewText).toContain('<memory_delta>')
    expect(turn2NewText).toContain(`${base1.record.id}(已遗忘)`)
    expect(turn2NewText).toContain(`${base2.record.id}(已更正为：「默认使用四空格缩进」)`)
    expect(turn2NewText).toContain('禁止在 stdio 服务使用 console.log')
    // Zero forgotten plaintext echoed inside the delta notice
    expect(turn2NewText).not.toContain('构建验证统一走 pnpm')
    expect(turn2NewText).not.toContain('默认使用双空格缩进')
  })
})
