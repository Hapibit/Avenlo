import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  callConfigEquals,
  createUserMessage,
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import {
  BudgetLedger,
  budgetDynamicPreStepBlocks,
  closeStoreBudgetLedger,
  configureBackgroundBudgetLedger,
  configureTurnDynamicTokenBudget,
  DEFAULT_BACKGROUND_TOKEN_BUDGET,
  estimateMemoryTokenCount,
  reserveBackgroundExtraCall,
  resolveDailyBackgroundBudgetWindow,
} from '../src/budget-ledger.ts'
import { enrichMemoryCardsWithModel, rerankRecallCandidates } from '../src/llm-index.ts'
import { tryBackgroundText } from '../src/remote-background-text.ts'
import { MemoryStore } from '../src/store.ts'
import { collectPromotableUsageEntries } from '../src/store-usage-promotion.ts'
import { memoryId } from '../src/durable.ts'
import type { MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  configureBackgroundBudgetLedger(undefined)
  configureTurnDynamicTokenBudget(undefined)
  vi.useRealTimers()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class RecordingTextAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly replyText: string
  private readonly reasoningDefault: ReasoningEffortId | undefined

  constructor(replyText = 'ok', reasoningDefault?: ReasoningEffortId) {
    super()
    this.replyText = replyText
    this.reasoningDefault = reasoningDefault
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 8192 },
      ...(this.reasoningDefault === undefined
        ? {}
        : {
          reasoning: {
            defaultEffort: this.reasoningDefault,
            efforts: [
              { id: 'off' as ReasoningEffortId, name: 'Off' },
              { id: this.reasoningDefault, name: 'Default' },
            ],
          },
        }),
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.replyText }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.replyText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeRecord(id: string, text: string, scope: MemoryRecord['scope'] = { kind: 'global' }): MemoryRecord {
  const now = '2026-12-17T08:00:00.000Z'
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text,
    status: 'active',
    scope,
    source: { kind: 'owner-ui', operationId: `op-${id}`, nature: 'reported', detail: 'test' },
    createdAt: now,
    lastUsedAt: now,
    approvedBy: 'owner',
    useCount: 0,
  }
}

function extractCoreBlock(req: GenerateOptions): string | undefined {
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

function extractAvenloMemoryTexts(req: GenerateOptions): string[] {
  return req.messages
    .filter(m => m.source?.kind === 'avenlo-memory')
    .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
}

describe('memory audit P0/P1/P2 fixes (#01, #03, #04, #05, #13)', () => {
  it('Audit #01: keeps <core_memory> byte-identical on pure add, immediately purges forgotten/muted plaintext from <core_memory> and <memory_invalidation>', async () => {
    const home = await makeTempDir('avenlo-audit01-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingTextAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('audit-01-sess'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `a01-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }

    const r1 = await ui.remember(agent, '机密忌口：绝对不要吃香菜', 'user_fact', 'global', undefined, sig)
    const r2 = await ui.remember(agent, '代码注释一律用中文写清楚', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in r1 || r1.record === undefined || 'cancelled' in r2 || r2.record === undefined) {
      throw new Error('expected initial records')
    }
    const id1 = r1.record.id
    const id2 = r2.record.id

    await sendTurn('你好，开始工作')
    const core1 = extractCoreBlock(adapter.requests.at(-1)!)
    expect(core1).toContain('绝对不要吃香菜')
    expect(core1).toContain('代码注释一律用中文写清楚')

    // Pure mid-session remember keeps <core_memory> byte-identical (KV-Cache hit)
    const r3 = await ui.remember(agent, '默认使用 pnpm test 跑验证', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in r3 || r3.record === undefined) throw new Error('expected r3')
    await sendTurn('继续')
    const reqAdd = adapter.requests.at(-1)!
    expect(extractCoreBlock(reqAdd)).toBe(core1)
    expect(extractAvenloMemoryTexts(reqAdd).join('\n')).toContain('<memory_update>')
    expect(extractAvenloMemoryTexts(reqAdd).join('\n')).toContain('默认使用 pnpm test 跑验证')

    // Forget id1 -> next request MUST immediately purge '绝对不要吃香菜' from <core_memory> AND <memory_invalidation>
    await ui.forget(agent, [id1], sig)
    await sendTurn('继续')
    const reqForget = adapter.requests.at(-1)!
    const coreAfterForget = extractCoreBlock(reqForget)
    expect(coreAfterForget).toBeDefined()
    expect(coreAfterForget).not.toBe(core1)
    expect(coreAfterForget).not.toContain('绝对不要吃香菜')
    expect(coreAfterForget).toContain('代码注释一律用中文写清楚')
    const noticesForget = extractAvenloMemoryTexts(reqForget).join('\n')
    expect(noticesForget).toContain('<memory_invalidation>')
    expect(noticesForget).toContain(`${id1}(已遗忘)`)
    expect(noticesForget).not.toContain('绝对不要吃香菜')

    // Mute id2 -> next request MUST immediately purge '代码注释一律用中文写清楚' from <core_memory> and emit mute notice without plaintext
    await ui.muteRecordForSession(agent, id2, sig)
    await sendTurn('继续')
    const reqMute = adapter.requests.at(-1)!
    const coreAfterMute = extractCoreBlock(reqMute)
    expect(coreAfterMute).toBeDefined()
    expect(coreAfterMute).not.toContain('代码注释一律用中文写清楚')
    expect(coreAfterMute).not.toContain('绝对不要吃香菜')
    const noticesMute = extractAvenloMemoryTexts(reqMute).join('\n')
    expect(noticesMute).toContain(`${id2}(本会话已临时忽略)`)
    expect(noticesMute).not.toContain('代码注释一律用中文写清楚')
  })

  it('Audit #03: budgets JSON-array <recalled_memory> item-by-item and records delivery/usage/feedback ONLY for kept IDs', async () => {
    const idA = memoryId('rec-json-a')
    const idB = memoryId('rec-json-b')
    const itemA = { category: 'user_fact', scope: 'global', text: '工作区编译脚本统一使用 pnpm run build:check 执行类型校验' }
    const itemB = { category: 'user_fact', scope: 'global', text: '性能剖析需要额外采集火焰图与堆快照样本后再下结论' }
    const twoItemJsonBlock = `<recalled_memory>\n${JSON.stringify([itemA, itemB])}\n</recalled_memory>`
    const oneItemJsonBlock = `<recalled_memory>\n${JSON.stringify([itemA])}\n</recalled_memory>`
    const oneItemTokens = estimateMemoryTokenCount(oneItemJsonBlock)
    const twoItemTokens = estimateMemoryTokenCount(twoItemJsonBlock)
    expect(twoItemTokens).toBeGreaterThan(oneItemTokens)

    // 1. Pure unit check: budget fits 1 item -> valid 1-element JSON array & keptRecalledIds = [idA]
    const partial = budgetDynamicPreStepBlocks({
      coreUpdateBlock: '',
      recalledBlock: twoItemJsonBlock,
      maxTurnTokens: oneItemTokens,
      recalledIds: [idA, idB],
    })
    expect(partial.trimmed).toBe(true)
    expect(partial.keptRecalledCount).toBe(1)
    expect(partial.keptRecalledIds).toEqual([idA])
    const innerPartial = /<recalled_memory>\s*([\s\S]*?)\s*<\/recalled_memory>/u.exec(partial.recalledBlock)?.[1]
    expect(innerPartial).toBeDefined()
    expect(JSON.parse(innerPartial!)).toEqual([itemA])

    // Budget too small for even 1 item -> completely dropped, 0 kept IDs
    const dropped = budgetDynamicPreStepBlocks({
      coreUpdateBlock: '',
      recalledBlock: twoItemJsonBlock,
      maxTurnTokens: Math.max(1, oneItemTokens - 5),
      recalledIds: [idA, idB],
    })
    expect(dropped.recalledBlock).toBe('')
    expect(dropped.keptRecalledCount).toBe(0)
    expect(dropped.keptRecalledIds).toEqual([])

    // 2. End-to-end pre-step integration: 2 recalled items, budget allows 1, then drops all
    const home = await makeTempDir('avenlo-audit03-e2e-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingTextAdapter('了解，已遵循全部规范完成检查。')
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('audit-03-root'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    // Seed two >220-char facts after Turn 1 so they are truncated in <memory_update> and recalled via <recalled_memory>
    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `a03-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }
    await sendTurn('初始化会话基线')

    const s1 = await ui.remember(
      agent,
      `阅读习惯一：${'喜欢坐在南阳台藤椅上泡乌龙茶翻看纸质历史传记、人物评传与近代科技史随笔，用钢笔在牛皮纸活页本摘录年代脉络并整理书架标签。'.repeat(4)}手边常放着量子路由压测基准手册作为日常参考读物。`,
      'user_fact',
      'global',
      undefined,
      sig,
    )
    const s2 = await ui.remember(
      agent,
      `运动习惯二：${'经常去城东体育公园沿湖塑胶跑道慢跑五公里并做拉伸训练，跑完去老面馆吃一碗清汤阳春面配溏心荷包蛋再记录有氧配速与步频。'.repeat(4)}随身记事本常核对量子路由日志审计手册里的打卡记录。`,
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in s1 || s1.record === undefined || 'cancelled' in s2 || s2.record === undefined) {
      throw new Error('expected saved recall items')
    }
    expect(s1.record.text.length).toBeGreaterThan(210)
    expect(s2.record.text.length).toBeGreaterThan(210)
    const memDir = join(home, 'avenlo')
    const inspectStore = await MemoryStore.open(memDir)
    cleanups.push(async () => { inspectStore.close() })

    // Pre-compute exact 1-item <recalled_memory> token cost (+ coreUpdateBlock cost for 2 updates) so only 1 recalled item fits
    // Note: use global facts > 200? Actually ensure > 200 chars so both are truncated in <memory_update> and eligible for <recalled_memory>
    const updatePrefix = '<memory_update>\n以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：'
    const formatUpdateItem = (rec: MemoryRecord) => {
      const snippet = rec.text.length > 200 ? `${rec.text.slice(0, 200)}…` : rec.text
      return `[${rec.category}/${rec.scope.kind}] ${snippet}`
    }
    const expectedCoreUpdate = `${updatePrefix}${formatUpdateItem(s2.record)}；${formatUpdateItem(s1.record)}\n</memory_update>`
    const coreUpdateTokens = estimateMemoryTokenCount(expectedCoreUpdate)
    const sample1 = `<recalled_memory>\n${JSON.stringify([{ category: 'user_fact', scope: s1.record.scope.kind, text: s1.record.text }])}\n</recalled_memory>`
    const sample2 = `<recalled_memory>\n${JSON.stringify([{ category: 'user_fact', scope: s2.record.scope.kind, text: s2.record.text }])}\n</recalled_memory>`
    const twoItems = `<recalled_memory>\n${JSON.stringify([
      { category: 'user_fact', scope: s1.record.scope.kind, text: s1.record.text },
      { category: 'user_fact', scope: s2.record.scope.kind, text: s2.record.text },
    ])}\n</recalled_memory>`
    const maxSingleTokens = Math.max(estimateMemoryTokenCount(sample1), estimateMemoryTokenCount(sample2))
    const bothItemsTokens = estimateMemoryTokenCount(twoItems)
    expect(bothItemsTokens).toBeGreaterThan(maxSingleTokens + 10)
    const singleBudget = coreUpdateTokens + maxSingleTokens + 4
    configureTurnDynamicTokenBudget(singleBudget)

    const feedbackSpy = vi.spyOn(MemoryStore.prototype, 'recordRetrievalFeedback')
    const usageSpy = vi.spyOn(MemoryStore.prototype, 'recordMatchedUsage')
    await sendTurn('请告诉我量子路由压测基准手册和量子路由日志审计手册有哪些？')

    const reqPartial = adapter.requests.at(-1)!
    const recallTextPartial = extractAvenloMemoryTexts(reqPartial).join('\n')
    const matchPartial = /<recalled_memory>\s*([\s\S]*?)\s*<\/recalled_memory>/u.exec(recallTextPartial)
    expect(matchPartial).not.toBeNull()
    const parsedPartial = JSON.parse(matchPartial![1]!) as { text: string }[]
    expect(parsedPartial).toHaveLength(1)

    const keptId = parsedPartial[0]!.text.includes('压测基准') ? s1.record.id : s2.record.id
    const droppedId = keptId === s1.record.id ? s2.record.id : s1.record.id
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(usageSpy).toHaveBeenCalled()
    expect(usageSpy.mock.calls.flatMap(call => call[0])).toEqual([keptId])
    const reopenedAfterPartial = await MemoryStore.open(memDir)
    cleanups.push(async () => { reopenedAfterPartial.close() })
    expect(reopenedAfterPartial.get(keptId)?.useCount).toBe(1)
    expect(reopenedAfterPartial.get(droppedId)?.useCount).toBe(0)
    const feedbackIds = feedbackSpy.mock.calls.flatMap(call => call[0].recordIds ?? [])
    expect(feedbackIds).toContain(keptId)
    expect(feedbackIds).not.toContain(droppedId)

    // Now set budget tiny so ALL recalled items drop: 0 recalled items delivered and dropped item stays at 0 useCount
    const s3 = await ui.remember(
      agent,
      `烘焙习惯三：${'擅长在厨房用低温发酵面团制作全麦核桃欧包，面粉和水比例控制百分之七十二，出炉晾凉切片冷冻再用铸铁平底锅复烤配黑咖啡。'.repeat(4)}另外手写记录星云缓存淘汰策略手册里的生活灵感清单。`,
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in s3 || s3.record === undefined) throw new Error('expected s3')
    usageSpy.mockClear()
    configureTurnDynamicTokenBudget(12)
    await sendTurn('星云缓存淘汰策略手册怎么看？')
    const reqDropped = adapter.requests.at(-1)!
    const turn3AvenloTexts = reqDropped.messages
      .slice(reqPartial.messages.length)
      .filter(m => m.source?.kind === 'avenlo-memory')
      .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
      .join('\n')
    expect(turn3AvenloTexts).not.toContain('<recalled_memory>')
    expect(turn3AvenloTexts).not.toContain('星云缓存淘汰策略手册')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(usageSpy).not.toHaveBeenCalled()
    const reopenedAfterDrop = await MemoryStore.open(memDir)
    cleanups.push(async () => { reopenedAfterDrop.close() })
    expect(reopenedAfterDrop.get(s3.record.id)?.useCount).toBe(0)
  })

  it('Audit #04: spreads prepared.config in prepareCall for DeepSeek reasoningEffort and reports non-silent diagnostics', async () => {
    const records = [
      makeRecord('r1', '早上喜欢喝手冲咖啡'),
      makeRecord('r2', '数据库迁移必须先验证回滚脚本并备份元数据'),
    ]

    // 1. Strict prepareCall mock simulating DeepSeek default reasoningEffort + INVALID_PREPARED_CALL guard
    const strictPrepareCall = vi.fn(async (config: { provider: string; model: string; maxTokens?: number }) => {
      const resolvedConfig = {
        provider: config.provider,
        model: config.model,
        ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
        reasoningEffort: 'medium' as ReasoningEffortId,
      }
      return {
        config: resolvedConfig,
        stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
          if (!callConfigEquals(options, resolvedConfig)) {
            throw new LlmError('prepared LLM call config changed before adapter dispatch', 'INVALID_PREPARED_CALL')
          }
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '[2, 1]' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    })
    const strictCtx = {
      logger: { debug: vi.fn() },
      get(key: string) {
        if (key === 'llm') return { prepareCall: strictPrepareCall, stream: vi.fn() }
        return undefined
      },
    }
    const agent = {
      status: 'running',
      session: { id: SessionId('sess-ds-rerank') },
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    }
    const res = await rerankRecallCandidates({
      ctx: strictCtx as never,
      agent: agent as never,
      query: '数据库迁移规范',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(strictPrepareCall).toHaveBeenCalledTimes(1)
    expect(res.rerankedBy).toBe('llm-listwise')
    expect(res.diagnosticReason).toBe('ok')
    expect(res.records.map(r => r.id)).toEqual([memoryId('r2'), memoryId('r1')])

    // 2. Real LlmRuntime + RecordingTextAdapter with defaultEffort='medium' also succeeds end-to-end
    const realCtx = new Context()
    cleanups.push(() => realCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(realCtx)
    const realAdapter = new RecordingTextAdapter('[2, 1]', 'medium' as ReasoningEffortId)
    realCtx.llm.registerAdapter(['deepseek'], realAdapter)
    const realRes = await rerankRecallCandidates({
      ctx: realCtx,
      agent: agent as never,
      query: '数据库迁移规范',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(realRes.rerankedBy).toBe('llm-listwise')
    expect(realRes.diagnosticReason).toBe('ok')
    expect(realRes.records.map(r => r.id)).toEqual([memoryId('r2'), memoryId('r1')])
    expect(realAdapter.requests).toHaveLength(1)

    // 3. Explicit INVALID_PREPARED_CALL surfaces config-mismatch diagnostic and logs debug instead of silent swallow
    const mismatchLogger = { debug: vi.fn() }
    const mismatchCtx = {
      logger: mismatchLogger,
      get(key: string) {
        if (key === 'llm') {
          return {
            prepareCall: async () => ({
              config: { provider: 'deepseek', model: 'deepseek-chat' },
              stream: () => {
                throw new LlmError('mismatch', 'INVALID_PREPARED_CALL')
              },
            }),
            stream: vi.fn(),
          }
        }
        return undefined
      },
    }
    const mismatchRes = await rerankRecallCandidates({
      ctx: mismatchCtx as never,
      agent: agent as never,
      query: '数据库迁移规范',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      signal: new AbortController().signal,
    })
    expect(mismatchRes.rerankedBy).toBe('none')
    expect(mismatchRes.diagnosticReason).toBe('config-mismatch')
    expect(mismatchLogger.debug).toHaveBeenCalled()

    // 4. enrichMemoryCardsWithModel also succeeds through strict prepareCall
    const memDir = await makeTempDir('avenlo-audit04-enrich-')
    const store = await MemoryStore.open(memDir)
    cleanups.push(async () => { store.close() })
    const sId = SessionId('sess-enrich')
    const saved = await store.remember({
      category: 'user_fact',
      text: '生产 Redis 实例严禁执行 KEYS 全量扫描命令',
      scope: { kind: 'global' },
      source: { sessionId: sId, seqs: [1], detail: 'user', nature: 'reported' },
    }, { sessionId: sId })
    const enrichAdapter = new RecordingTextAdapter(
      JSON.stringify([{ id: saved.record!.id, summary: '禁用 KEYS', aliases: ['redis scan'], tags: ['redis'] }]),
      'medium' as ReasoningEffortId,
    )
    const enrichCtx = new Context()
    cleanups.push(() => enrichCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(enrichCtx)
    enrichCtx.llm.registerAdapter(['deepseek'], enrichAdapter)
    const enrichRes = await enrichMemoryCardsWithModel({
      ctx: enrichCtx,
      agent: {
        status: 'idle',
        session: { id: sId },
        options: { provider: 'deepseek', model: 'deepseek-chat' },
      } as never,
      store,
      view: { sessionId: sId },
      signal: new AbortController().signal,
    })
    expect(enrichRes.enriched).toBe(1)
  })

  it('Audit #05: enforces daily rolling window, gates Bailian+LLM rerank and fallback attempts, and fails closed on broken persistent SQLite ledger', async () => {
    // 1. Daily rolling window rolls by UTC ISO date
    expect(resolveDailyBackgroundBudgetWindow(new Date('2026-12-17T23:59:59.000Z'))).toBe('bg:extra-calls:2026-12-17')
    expect(resolveDailyBackgroundBudgetWindow(new Date('2026-12-18T00:00:01.000Z'))).toBe('bg:extra-calls:2026-12-18')

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T23:59:50.000Z'))
    const rollLedger = new BudgetLedger({ inMemoryOnly: true })
    const day1Res = reserveBackgroundExtraCall({ ledger: rollLedger, estimatedCost: 100 })
    expect(day1Res).toMatchObject({ allowed: true, window: 'bg:extra-calls:2026-12-17', used: 100 })
    vi.setSystemTime(new Date('2026-12-18T00:00:05.000Z'))
    const day2Res = reserveBackgroundExtraCall({ ledger: rollLedger, estimatedCost: 100 })
    expect(day2Res).toMatchObject({
      allowed: true,
      window: 'bg:extra-calls:2026-12-18',
      granted: DEFAULT_BACKGROUND_TOKEN_BUDGET,
      used: 100,
    })
    vi.useRealTimers()

    // 2. Bailian & LLM rerank budget gating + distinct per-attempt creditIds
    const records = [makeRecord('b1', '首选测试记录'), makeRecord('b2', '次选测试记录')]
    const exhaustedLedger = new BudgetLedger({ inMemoryOnly: true })
    const emptyWin = resolveDailyBackgroundBudgetWindow()
    exhaustedLedger.grant(emptyWin, 10, 10, 'tiny-cap')
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const bailianSkipped = await rerankRecallCandidates({
      ctx: { get: () => undefined } as never,
      query: '测试查询',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'bailian',
      readBailianKey: async () => 'sk-bailian-dummy',
      isScopeAuthorized: () => true,
      budgetLedger: exhaustedLedger,
      signal: new AbortController().signal,
    })
    expect(bailianSkipped.rerankedBy).toBe('none')
    expect(bailianSkipped.diagnosticReason).toBe('skipped-budget')
    expect(fetchSpy).not.toHaveBeenCalled()

    const prepareSpy = vi.fn()
    const llmSkipped = await rerankRecallCandidates({
      ctx: { get: (k: string) => (k === 'llm' ? { prepareCall: prepareSpy, stream: vi.fn() } : undefined) } as never,
      agent: {
        status: 'running',
        session: { id: SessionId('sess-llm-skip') },
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        tryGenerateEphemeral: vi.fn(),
      } as never,
      query: '测试查询',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      budgetLedger: exhaustedLedger,
      signal: new AbortController().signal,
    })
    expect(llmSkipped.rerankedBy).toBe('none')
    expect(llmSkipped.diagnosticReason).toBe('skipped-budget')
    expect(prepareSpy).not.toHaveBeenCalled()

    // Fallback attempt in rerank consumes distinct creditId suffix when tryGenerateEphemeral returns non-text
    const twoAttemptLedger = new BudgetLedger({ inMemoryOnly: true })
    twoAttemptLedger.grant('rerank-win', 100_000, 100_000, 'seed')
    const rerankFallbackRes = await rerankRecallCandidates({
      ctx: {
        get: (k: string) => (k === 'llm' ? {
          stream: () => (async function* () {
            yield { type: 'text-delta', index: 0, text: '[2, 1]' }
          })(),
        } : undefined),
      } as never,
      agent: {
        status: 'running',
        session: { id: SessionId('sess-fallback-credit') },
        options: { provider: 'deepseek', model: 'deepseek-chat' },
        tryGenerateEphemeral: vi.fn(async () => ({ kind: 'unavailable' as const })),
      } as never,
      query: '测试查询',
      records,
      limit: 2,
      recallStrategy: 'model-first',
      embeddingMode: 'lexical',
      budgetLedger: twoAttemptLedger,
      budgetWindow: 'rerank-win',
      creditId: 'rr-1',
      signal: new AbortController().signal,
    })
    expect(rerankFallbackRes.rerankedBy).toBe('llm-listwise')
    const rrSnap = twoAttemptLedger.getBudgetSnapshot('rerank-win').windows[0]!
    expect(rrSnap.used).toBeGreaterThan(240)

    // 3. remote-background-text.ts reserves :fallback attempt separately
    const bgCost = estimateMemoryTokenCount('bg prompt') + 1_024
    const oneCallLedger = new BudgetLedger({ inMemoryOnly: true })
    oneCallLedger.grant('bg-win', bgCost, bgCost, 'one-call')
    const streamSpy = vi.fn()
    const bgCtx = new Context()
    cleanups.push(() => bgCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(bgCtx)
    const bgHarness = await mountAgentLoopTestHarness(bgCtx)
    const bgAgent = await bgHarness.create(SessionId('sess-bg-fallback'), { provider: 'mock', model: 'mock' })
    vi.spyOn(bgAgent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'unavailable' })
    vi.spyOn(bgCtx.llm, 'prepareCall').mockImplementation(async () => {
      streamSpy()
      return {
        config: { provider: 'mock', model: 'mock', maxTokens: 1024 },
        retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
        adapterDefaults: {},
        stream: () => (async function* () {
          yield { type: 'text-delta', index: 0, text: 'fallback-ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    })
    const blockedFallback = await tryBackgroundText(bgCtx, bgAgent, 'bg prompt', new AbortController().signal, {
      ledger: oneCallLedger,
      window: 'bg-win',
      creditId: 'bg-op-1',
    })
    expect(blockedFallback).toBeUndefined()
    expect(streamSpy).not.toHaveBeenCalled()

    const twoCallLedger = new BudgetLedger({ inMemoryOnly: true })
    twoCallLedger.grant('bg-win-2', bgCost * 2, bgCost * 2, 'two-calls')
    const allowedFallback = await tryBackgroundText(bgCtx, bgAgent, 'bg prompt', new AbortController().signal, {
      ledger: twoCallLedger,
      window: 'bg-win-2',
      creditId: 'bg-op-2',
    })
    expect(allowedFallback).toBe('fallback-ok')
    expect(streamSpy).toHaveBeenCalledTimes(1)
    expect(twoCallLedger.getBudgetSnapshot('bg-win-2').windows[0]).toMatchObject({
      granted: bgCost * 2,
      used: bgCost * 2,
      remaining: 0,
    })

    // 4. Persistent SQLite failure fails closed with reason: 'ledger-unavailable' while local lexical recall works 100%
    const brokenDir = await makeTempDir('avenlo-broken-ledger-')
    const fileInsteadOfDir = join(brokenDir, 'not-a-directory')
    await writeFile(fileInsteadOfDir, 'corrupt', 'utf8')
    const brokenLedger = new BudgetLedger({ directory: fileInsteadOfDir })
    const failedReserve = brokenLedger.reserve('bg:extra-calls:2026-12-17', 50, 'broken-1')
    expect(failedReserve).toEqual({
      allowed: false,
      deduplicated: false,
      window: 'bg:extra-calls:2026-12-17',
      granted: 0,
      used: 0,
      remaining: 0,
      backend: 'memory',
      reason: 'ledger-unavailable',
    })
    // Subsequent reserve stays fail-closed
    expect(brokenLedger.reserve('bg:extra-calls:2026-12-17', 10, 'broken-2')).toMatchObject({
      allowed: false,
      reason: 'ledger-unavailable',
    })

    // Local lexical recall works even when background budget ledger is broken
    const store = await MemoryStore.open(await makeTempDir('avenlo-local-recall-ok-'))
    cleanups.push(async () => { store.close() })
    const lSid = SessionId('sess-local-ok')
    await store.remember({
      category: 'user_fact',
      text: '本地词法召回在外部账本不可用时依然保持可用',
      scope: { kind: 'global' },
      source: { sessionId: lSid, seqs: [1], detail: 'user', nature: 'reported' },
    }, { sessionId: lSid })
    const localRes = await store.recallDetailed('外部账本不可用 本地词法召回', { sessionId: lSid }, undefined, 5, undefined, { readOnly: true })
    expect(localRes.mode).toBe('keyword')
    expect(localRes.records).toHaveLength(1)
  })

  it('Audit #13: avoids full-record scan and full visibleById Map allocation on lexical recallDetailed while returning identical hits', async () => {
    const dir = await makeTempDir('avenlo-audit13-lexical-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('sess-audit13')
    const view = { sessionId: sid }

    for (let i = 0; i < 60; i += 1) {
      const text = i === 42
        ? '零全表扫描优化目标：分布式事务幂等补偿协议说明'
        : `日常背景条目编号 ${String(i)}：常规服务巡检与监控指标说明`
      await store.remember({
        category: 'user_fact',
        text,
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [i + 1], detail: 'seed', nature: 'reported' },
      }, view)
    }

    // Warm snapshot cache on first call, then spy on Array.prototype.filter during subsequent lexical recallDetailed
    const first = await store.recallDetailed('分布式事务幂等补偿协议', view, undefined, 5, undefined, { readOnly: true })
    expect(first.mode).toBe('keyword')
    expect(first.reason).toBe('embedding-unconfigured')
    expect(first.missing).toBe(60)
    expect(first.complete).toBe(false)
    expect(first.records[0]?.text).toContain('分布式事务幂等补偿协议')

    const filterSpy = vi.spyOn(Array.prototype, 'filter')
    const second = await store.recallDetailed('分布式事务幂等补偿协议', view, undefined, 5, undefined, { readOnly: true })
    const fullArrayFilters = filterSpy.mock.contexts.filter(target => Array.isArray(target) && target.length >= 60)
    expect(fullArrayFilters).toHaveLength(0)
    expect(second.records.map(r => r.id)).toEqual(first.records.map(r => r.id))
    expect(second.missing).toBe(60)
    expect(second.complete).toBe(false)
  })

  it('W5 P1: budgets studyDueBlock and v3Block under shared pre-step token cap while preserving frozen <core_memory>', async () => {
    const idA = memoryId('w5-rec-a')
    const idB = memoryId('w5-rec-b')
    const coreUpdateBlock = '<memory_update>\n[user_fact/global] 核心更新条目保持最高优先级\n</memory_update>'
    const itemA = { category: 'user_fact', scope: 'global', text: '架构决策第一条：服务端统一采用确定性状态机表达' }
    const itemB = { category: 'user_fact', scope: 'global', text: '架构决策第二条：所有外部输入必须在系统边界完成结构验证' }
    const recalledBlock = `<recalled_memory>\n${JSON.stringify([itemA, itemB])}\n</recalled_memory>`
    const studyItems = [
      { id: 'study-1', mastery: 'weak', text: '傅里叶级数收敛判定与狄利克雷充分条件复习卡片' },
      { id: 'study-2', mastery: 'weak', text: '动态规划状态压缩与位掩码转移方程错题复测条目' },
    ]
    const studyDueBlock = `<study_review_due>\n${JSON.stringify(studyItems)}\n</study_review_due>`
    const v3Block = [
      '<prospective_reminders>',
      '以下前瞻约定已命中当前语境（由主人预先设定）：',
      '- 部署上线前检查数据库连接池大小与回滚脚本',
      '</prospective_reminders>',
    ].join('\n')

    const coreTokens = estimateMemoryTokenCount(coreUpdateBlock)
    const recalledTokens = estimateMemoryTokenCount(recalledBlock)
    const studyOneItemBlock = `<study_review_due>\n${JSON.stringify([studyItems[0]])}\n</study_review_due>`
    const studyOneTokens = estimateMemoryTokenCount(studyOneItemBlock)

    // 1. Total over budget -> drops v3Block first, trims studyDueBlock to 1 item, keeps coreUpdateBlock & recalledBlock intact
    const partialStudyBudget = coreTokens + recalledTokens + studyOneTokens + 1
    const trimmedLower = budgetDynamicPreStepBlocks({
      coreUpdateBlock,
      recalledBlock,
      studyDueBlock,
      v3Block,
      maxTurnTokens: partialStudyBudget,
      recalledIds: [idA, idB],
    })
    expect(trimmedLower.trimmed).toBe(true)
    expect(trimmedLower.coreUpdateBlock).toBe(coreUpdateBlock)
    expect(trimmedLower.recalledBlock).toBe(recalledBlock)
    expect(trimmedLower.keptRecalledIds).toEqual([idA, idB])
    expect(trimmedLower.studyDueBlock).toBe(studyOneItemBlock)
    expect(trimmedLower.v3Block).toBe('')
    expect(trimmedLower.totalTokens).toBeLessThanOrEqual(partialStudyBudget)

    // 2. Tighter budget fitting only coreUpdate + 1 recalled item drops studyDueBlock & v3Block cleanly
    const oneRecalledBlock = `<recalled_memory>\n${JSON.stringify([itemA])}\n</recalled_memory>`
    const corePlusOneBudget = coreTokens + estimateMemoryTokenCount(oneRecalledBlock) + 1
    const trimmedRecalled = budgetDynamicPreStepBlocks({
      coreUpdateBlock,
      recalledBlock,
      studyDueBlock,
      v3Block,
      maxTurnTokens: corePlusOneBudget,
      recalledIds: [idA, idB],
    })
    expect(trimmedRecalled.coreUpdateBlock).toBe(coreUpdateBlock)
    expect(trimmedRecalled.keptRecalledIds).toEqual([idA])
    expect(trimmedRecalled.studyDueBlock).toBe('')
    expect(trimmedRecalled.v3Block).toBe('')
    expect(trimmedRecalled.totalTokens).toBeLessThanOrEqual(corePlusOneBudget)

    // 3. Real AgentLoop pre-step integration: tight dynamic cap trims studyDue + v3 without altering frozen <core_memory>
    const home = await makeTempDir('avenlo-w5-budget-')
    vi.stubEnv('DSH_HOME', home)
    const memDir = join(home, 'avenlo')
    const seedStore = await MemoryStore.open(memDir)
    const seedSid = SessionId('w5-seed')
    await seedStore.remember({
      category: 'user_fact',
      text: '核心铁律：所有配置变更必须保留可验证回滚脚本。',
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [1], detail: 'seed', nature: 'reported' },
    }, { sessionId: seedSid })
    await seedStore.remember({
      category: 'user_fact',
      text: `长篇参考：${'量子路由容错压测需要提前准备隔离环境与全量流量回放基准样本。'.repeat(5)}`,
      domain: 'study',
      kind: 'mistake',
      mastery: 'weak',
      fsrs: {
        difficulty: 6,
        stabilityDays: 1,
        lastReviewedAt: '2024-12-30T00:00:00.000Z',
        nextReviewAt: '2025-01-01T00:00:00.000Z',
        reps: 1,
        lapses: 1,
        verifiedIntervals: 0,
      },
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [2], detail: 'seed-study', nature: 'reported' },
    }, { sessionId: seedSid })
    await seedStore.v3.addProspectiveTrigger({
      triggerType: 'topic_mention',
      condition: '复习错题',
      actionPrompt: '提醒核对量子路由容错压测错题复盘清单并附带超长前瞻提示详情以测试动态总预算上限控制逻辑是否会优先裁剪最低优先级块',
      cadence: 'recurring',
    })
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingTextAdapter('收到，开始复盘。')
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('w5-budget-e2e'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `w5b-${agent.session.seq}` },
      }))
      await agent.whenIdle()
    }
    await sendTurn('初始化基线')
    const frozenCore = extractCoreBlock(adapter.requests.at(-1)!)
    expect(frozenCore).toContain('所有配置变更必须保留可验证回滚脚本')

    await ui.remember(agent, '日常饮品偏好：下午固定喝无糖热红茶不加奶', 'user_fact', 'global', undefined, sig)
    const updateSample = '<memory_update>\n以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：[user_fact/global] 日常饮品偏好：下午固定喝无糖热红茶不加奶\n</memory_update>'
    configureTurnDynamicTokenBudget(estimateMemoryTokenCount(updateSample) + 4)
    await sendTurn('请开始复习错题并检查量子路由容错压测')
    const reqBudgeted = adapter.requests.at(-1)!
    expect(extractCoreBlock(reqBudgeted)).toBe(frozenCore)
    const dynamicTexts = reqBudgeted.messages
      .slice(adapter.requests[0]!.messages.length)
      .filter(m => m.source?.kind === 'avenlo-memory')
      .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
    const combinedDynamic = dynamicTexts.join('\n')
    expect(combinedDynamic).toContain('<memory_update>')
    expect(combinedDynamic).not.toContain('<prospective_reminders>')
  })

  it('W5 P1: passive pre-step exposure alone does not promote short_term noise or negative-utility records while explicit search still promotes', async () => {
    const home = await makeTempDir('avenlo-w5-passive-promo-')
    vi.stubEnv('DSH_HOME', home)
    const memDir = join(home, 'avenlo')
    const seedStore = await MemoryStore.open(memDir)
    const seedSid = SessionId('w5-promo-seed')

    // Fill 4KB <core_memory> budget with feedback-kind long_term items so our short_term item stays in overflow <recalled_memory>
    for (let i = 0; i < 16; i += 1) {
      await seedStore.remember({
        category: 'user_fact',
        kind: 'feedback',
        text: `核心基线反馈条目 ${String(i)}：${'工程规范要求关键模块必须具备可验证契约与确定性回归覆盖，长期固化留存于核心前缀窗口并占满前缀容量。'.repeat(2)}`,
        tier: 'long_term',
        trustTier: 'T0_OWNER',
        reusableKind: 'constraint',
        scope: { kind: 'global' },
        source: { sessionId: seedSid, seqs: [i + 1], detail: 'seed-core', nature: 'reported' },
      }, { sessionId: seedSid })
    }
    const passiveShort = (await seedStore.remember({
      category: 'user_fact',
      text: '临时测试网关端口 7654 仅供本次压测对照使用，调试完毕可清理',
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [99], detail: 'seed-short', nature: 'reported' },
    }, { sessionId: seedSid })).record!
    expect(passiveShort.tier).toBe('short_term')
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingTextAdapter('明白。')
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)

    // Passive pre-step injection across two distinct root sessions reaches useCount = 2 without explicit adoption
    const agentA = await loop.create(SessionId('w5-passive-a'), { provider: 'mock', model: 'mock' })
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '临时测试网关端口 7654 压测对照情况如何？' }],
      source: { kind: 'user', rpcId: 'p-a1' },
    }))
    await agentA.whenIdle()
    expect(extractAvenloMemoryTexts(adapter.requests.at(-1)!).join('\n')).toContain('7654')

    const agentB = await loop.create(SessionId('w5-passive-b'), { provider: 'mock', model: 'mock' })
    agentB.followup(createUserMessage({
      content: [{ type: 'text', text: '再次询问临时测试网关端口 7654 压测对照日志' }],
      source: { kind: 'user', rpcId: 'p-b1' },
    }))
    await agentB.whenIdle()
    expect(extractAvenloMemoryTexts(adapter.requests.at(-1)!).join('\n')).toContain('7654')

    await new Promise(resolve => setTimeout(resolve, 40))
    const checkStore = await MemoryStore.open(memDir)
    cleanups.push(async () => { checkStore.close() })
    const afterPassive = checkStore.get(passiveShort.id)
    expect(afterPassive?.useCount).toBeGreaterThanOrEqual(2)
    expect(afterPassive?.tier).toBe('short_term')

    // Negative utility (hit_unadopted / noise_dismissed) blocks collectPromotableUsageEntries even when useCount >= 2
    const negativeBlocked = collectPromotableUsageEntries([afterPassive!], {
      utilityScoreOf: () => -0.8,
    })
    expect(negativeBlocked.promotableIds).toEqual([])

    // Explicit retrieval (non-readonly recallDetailed) on neutral/positive short_term record still promotes cleanly
    const explicitRec = (await checkStore.remember({
      category: 'user_fact',
      text: '本周联调专用模拟回调地址 localhost:9881/hook',
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('w5-explicit'), seqs: [1], detail: 'seed-explicit', nature: 'reported' },
    }, { sessionId: SessionId('w5-explicit') })).record!
    await checkStore.recallDetailed('9881 hook 模拟回调地址', { sessionId: SessionId('w5-explicit') })
    await checkStore.recallDetailed('9881 hook 模拟回调地址', { sessionId: SessionId('w5-explicit') })
    expect(checkStore.get(explicitRec.id)?.tier).toBe('long_term')
    expect(checkStore.get(explicitRec.id)?.reuseCount).toBe(2)
  })

  it('P1 BudgetLedger: keeps withDb read fallback truly lazy (never poisoning memBudgets) and recovers after transient EACCES/SQLITE_READONLY cooldown', async () => {
    const dir = await makeTempDir('avenlo-budget-lazy-cooldown-')
    const { openCoreDb, closeCoreDb } = await import('../src/core-db.ts')
    const coreDb = openCoreDb(dir)
    cleanups.push(async () => { closeCoreDb(dir) })

    let clock = 10_000
    const ledger = new BudgetLedger({ coreDb, now: () => clock, sqliteRetryCooldownMs: 5_000 })
    cleanups.push(async () => { ledger.close() })

    // 1. Seed a tight exhausted window in SQLite
    expect(ledger.grant('win-tight', 50, 50, 'seed-tight')).toMatchObject({ applied: true, granted: 50, remaining: 50 })
    expect(ledger.reserve('win-tight', 50, 'use-tight')).toMatchObject({ allowed: true, used: 50, remaining: 0, backend: 'sqlite' })

    // Spy on coreDb.withRead: ensureDefaultWindowGrant must pass a lazy sentinel (NEVER eagerly evaluating fallback)
    const withReadSpy = vi.spyOn(coreDb, 'withRead')
    ledger.ensureDefaultWindowGrant('win-tight', 2_000_000)
    expect(withReadSpy).toHaveBeenCalled()
    expect(typeof withReadSpy.mock.calls[0]?.[1]).toBe('symbol')
    expect(ledger.reserve('win-tight', 1, 'over-tight')).toMatchObject({ allowed: false, granted: 50, used: 50, remaining: 0 })

    // 2. When SQLite reads transiently fail, ensureDefaultWindowGrant MUST NOT poison memBudgets!
    const failReadOnce = vi.spyOn(coreDb, 'withRead').mockImplementation((_fn, fallback) => fallback)
    const failWriteOnce = vi.spyOn(coreDb, 'withImmediateTx').mockImplementation(() => {
      throw Object.assign(new Error('SQLITE_READONLY: attempt to write a readonly database'), { code: 'SQLITE_READONLY' })
    })
    ledger.ensureDefaultWindowGrant('win-unseen', 2_000_000)
    expect(ledger.getBudgetSnapshot('win-unseen')).toMatchObject({ backend: 'memory', windows: [] })
    // During cooldown window (clock = 12_000 < 15_000), reserve stays fail-closed without retrying SQLite
    const txCallsBeforeCooldown = failWriteOnce.mock.calls.length
    clock = 12_000
    expect(ledger.reserve('win-tight', 10, 'during-cooldown')).toMatchObject({
      allowed: false,
      backend: 'memory',
      reason: 'ledger-unavailable',
    })
    expect(failWriteOnce.mock.calls.length).toBe(txCallsBeforeCooldown)

    // 3. Transient EACCES/SQLITE_READONLY clears & clock advances past cooldown -> SQLite recovers cleanly!
    failReadOnce.mockRestore()
    failWriteOnce.mockRestore()
    clock = 15_000
    const recoveredGrant = ledger.grant('win-recovered', 200, 200, 'rec-grant')
    expect(recoveredGrant).toMatchObject({ applied: true, granted: 200, remaining: 200 })
    const recoveredReserve = ledger.reserve('win-recovered', 75, 'rec-use')
    expect(recoveredReserve).toMatchObject({ allowed: true, used: 75, remaining: 125, backend: 'sqlite' })
    // And win-unseen was NEVER silently flushed into SQLite from poisoned memBudgets!
    expect(ledger.getBudgetSnapshot('win-unseen')).toMatchObject({ backend: 'sqlite', windows: [] })
    expect(ledger.getBudgetSnapshot('win-recovered')).toMatchObject({
      backend: 'sqlite',
      windows: [{ window: 'win-recovered', granted: 200, used: 75, remaining: 125 }],
    })
  })

  it('AR2 P1 BudgetLedger: readonly reads never clear write cooldown or regress policyEpoch (1 -> 0), and fallback bumps after bumpPolicyEpochInTx recover monotonically (3 + 1 + 1 -> 5)', async () => {
    const { openCoreDb, closeCoreDb } = await import('../src/core-db.ts')

    // 2a. Readonly cooldown must NOT regress policyEpoch 1 -> 0 or clear write-failure cooldown
    const dirA = await makeTempDir('avenlo-budget-ar2-2a-')
    const coreDbA = openCoreDb(dirA)
    cleanups.push(async () => { closeCoreDb(dirA) })

    let clockA = 10_000
    const ledgerA = new BudgetLedger({ coreDb: coreDbA, now: () => clockA, sqliteRetryCooldownMs: 5_000 })
    cleanups.push(async () => { ledgerA.close() })
    expect(ledgerA.grant('seed-2a', 100, 100, 'seed-2a')).toMatchObject({ applied: true })
    expect(ledgerA.getPolicyEpoch()).toBe(0)

    const readonlySpyA = vi.spyOn(coreDbA, 'withImmediateTx').mockImplementation(() => {
      throw Object.assign(new Error('SQLITE_READONLY: attempt to write a readonly database'), { code: 'SQLITE_READONLY' })
    })
    expect(ledgerA.bumpPolicyEpoch()).toBe(1)
    expect(ledgerA.getPolicyEpoch()).toBe(1)

    // Advance past cooldown while SQLite is STILL readonly: withRead succeeds (DB still 0), MUST stay 1 (never 1 -> 0!)
    clockA = 15_000
    expect(ledgerA.getPolicyEpoch()).toBe(1)
    expect(ledgerA.getGeneration()).toBe(1)
    expect(ledgerA.snapshotEpoch()).toEqual({ policyEpoch: 1, generation: 1 })
    expect(ledgerA.getBudgetSnapshot('seed-2a')).toMatchObject({ policyEpoch: 1, generation: 1, backend: 'sqlite' })

    // Trigger write failure again to re-arm cooldown [15_000, 20_000); reads must NOT clear the write cooldown
    expect(ledgerA.reserve('seed-2a', 10, 'ro-write')).toMatchObject({ allowed: false, reason: 'ledger-unavailable' })
    const failedWritesBefore = readonlySpyA.mock.calls.length
    clockA = 16_000
    expect(ledgerA.getPolicyEpoch()).toBe(1)
    expect(ledgerA.reserve('seed-2a', 10, 'still-cooling')).toMatchObject({ allowed: false, reason: 'ledger-unavailable' })
    expect(readonlySpyA.mock.calls.length).toBe(failedWritesBefore)

    // Once SQLite becomes writable again after cooldown, next bump advances cleanly 1 -> 2
    readonlySpyA.mockRestore()
    clockA = 20_000
    expect(ledgerA.bumpPolicyEpoch()).toBe(2)
    expect(ledgerA.getPolicyEpoch()).toBe(2)
    expect(ledgerA.getGeneration()).toBe(2)

    // 2b. 3x bumpPolicyEpochInTx + SQLITE_READONLY fallback bump + recovery bump -> 5 (both readonly-readable & full-outage)
    const dirB = await makeTempDir('avenlo-budget-ar2-2b-')
    const coreDbB = openCoreDb(dirB)
    cleanups.push(async () => { closeCoreDb(dirB) })

    let clockB = 10_000
    const ledgerB = new BudgetLedger({ coreDb: coreDbB, now: () => clockB, sqliteRetryCooldownMs: 5_000 })
    cleanups.push(async () => { ledgerB.close() })

    expect(coreDbB.withImmediateTx((db, prepare) => ledgerB.bumpPolicyEpochInTx(db, prepare))).toBe(1)
    expect(coreDbB.withImmediateTx((db, prepare) => ledgerB.bumpPolicyEpochInTx(db, prepare))).toBe(2)
    expect(coreDbB.withImmediateTx((db, prepare) => ledgerB.bumpPolicyEpochInTx(db, prepare))).toBe(3)

    const readonlySpyB = vi.spyOn(coreDbB, 'withImmediateTx').mockImplementation(() => {
      throw Object.assign(new Error('SQLITE_READONLY: attempt to write a readonly database'), { code: 'SQLITE_READONLY' })
    })
    expect(ledgerB.bumpPolicyEpoch()).toBe(4)
    expect(ledgerB.getPolicyEpoch()).toBe(4)

    readonlySpyB.mockRestore()
    clockB = 15_000
    expect(ledgerB.bumpPolicyEpoch()).toBe(5)
    expect(ledgerB.getPolicyEpoch()).toBe(5)
    expect(ledgerB.getGeneration()).toBe(5)
    expect(ledgerB.bumpPolicyEpoch()).toBe(6)

    // Also verify full read+write outage after 3x bumpPolicyEpochInTx still preserves the fallback bump -> 5 on recovery
    const dirC = await makeTempDir('avenlo-budget-ar2-2b-full-')
    const coreDbC = openCoreDb(dirC)
    cleanups.push(async () => { closeCoreDb(dirC) })

    let clockC = 10_000
    const ledgerC = new BudgetLedger({ coreDb: coreDbC, now: () => clockC, sqliteRetryCooldownMs: 5_000 })
    cleanups.push(async () => { ledgerC.close() })

    expect(coreDbC.withImmediateTx((db, prepare) => ledgerC.bumpPolicyEpochInTx(db, prepare))).toBe(1)
    expect(coreDbC.withImmediateTx((db, prepare) => ledgerC.bumpPolicyEpochInTx(db, prepare))).toBe(2)
    expect(coreDbC.withImmediateTx((db, prepare) => ledgerC.bumpPolicyEpochInTx(db, prepare))).toBe(3)

    const readOutageC = vi.spyOn(coreDbC, 'withRead').mockImplementation((_fn, fallback) => fallback)
    const writeOutageC = vi.spyOn(coreDbC, 'withImmediateTx').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })
    ledgerC.bumpPolicyEpoch()

    readOutageC.mockRestore()
    writeOutageC.mockRestore()
    clockC = 15_000
    expect(ledgerC.bumpPolicyEpoch()).toBe(5)
    expect(ledgerC.getPolicyEpoch()).toBe(5)
    expect(ledgerC.getGeneration()).toBe(5)
  })
})
