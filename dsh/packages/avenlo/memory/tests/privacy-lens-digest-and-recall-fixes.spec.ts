import { mkdir, mkdtemp, rm } from 'node:fs/promises'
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
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import * as memory from '../src/index.ts'
import { getOwnerMemoryUi } from './memory-test-helpers.ts'
import { shouldRunPreStepRecall } from '../src/index-prestep-helpers.ts'
import { isSilentComplianceBehavioralRecord } from '../src/memory-governance.ts'
import { MAX_STAGE1_EXACT_IDENT_BOOST } from '../src/store-recall.ts'
import {
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  SILENT_COMPLIANCE_SOFT_FLOOR,
  UNADOPTED_UTILITY_FLOOR,
} from '../src/store-usage.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryV3Companion } from '../src/v3-companion.ts'
import type { MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo', 'memory'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 8192 },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '已完成本次请求的代码处理与检查。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已完成本次请求的代码处理与检查。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('memory privacy lens API, option-keyed pet digest cache, pre-step guard, and recall utility protections', () => {
  it('exposes getSessionLens, hasLiveMemory, classifyMemoryIds, and caches getPetDigest across option keys', async () => {
    const home = await makeTempDir('avenlo-mem-lens-digest-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    let disposed = false
    cleanups.push(async () => {
      if (!disposed) await ctx.fiber.dispose()
    })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('lens-digest-root')
    const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    if (ui === undefined) throw new Error('missing avenloMemoryUi')
    const sig = new AbortController().signal

    // 1. getSessionLens tracks live policy transitions and falls back cleanly
    expect(ctx.avenloMemoryContext.getSessionLens(sid)).toBe('full')
    expect(ctx.avenloMemoryContext.getSessionLens('')).toBe('full')
    await ui.setSessionLens(agent, 'workspace', sig)
    expect(ctx.avenloMemoryContext.getSessionLens(sid)).toBe('workspace')
    await ui.setSessionLens(agent, 'incognito', sig)
    expect(ctx.avenloMemoryContext.getSessionLens(sid)).toBe('incognito')
    await ui.setSessionLens(agent, 'full', sig)
    expect(ctx.avenloMemoryContext.getSessionLens(sid)).toBe('full')

    // 2. hasLiveMemory & classifyMemoryIds distinguish active vs forgotten/absent IDs
    const savedIds: memory.MemoryId[] = []
    const samples = [
      '周末喜欢在阳台冲泡桂花乌龙茶休息',
      '傍晚经常去河滨步道散步四十分钟',
      '约定下周六一起整理书房唱片架',
      '早餐偏爱全麦吐司配无糖豆浆',
      '睡前习惯阅读二十页历史随笔',
    ]
    for (const text of samples) {
      const res = await ui.remember(agent, text, 'user_fact', 'global', undefined, sig)
      if ('cancelled' in res || res.record === undefined) throw new Error('expected saved memory')
      savedIds.push(res.record.id)
    }
    const [liveId, deletedId] = savedIds
    if (liveId === undefined || deletedId === undefined) throw new Error('missing saved IDs')
    await ui.forget(agent, [deletedId], sig)

    expect(ctx.avenloMemoryContext.hasLiveMemory(liveId)).toBe(true)
    expect(ctx.avenloMemoryContext.hasLiveMemory(deletedId)).toBe(false)
    expect(ctx.avenloMemoryContext.hasLiveMemory('m-nonexistent')).toBe(false)
    const classified = ctx.avenloMemoryContext.classifyMemoryIds([liveId, deletedId, 'm-nonexistent', '  '])
    expect([...classified.liveIds]).toEqual([liveId])
    expect(classified.missingIds.has(deletedId)).toBe(true)
    expect(classified.missingIds.has('m-nonexistent')).toBe(true)

    // 3. getPetDigest caches by normalized (maxItems, windowDays) key instead of bypassing when options !== undefined
    const snapshotSpy = vi.spyOn(MemoryStore.prototype, 'getPetDigestSnapshot')
    const now = Date.now()
    const digest12First = ctx.avenloMemoryDigest.getPetDigest(now, { maxItems: 12 })
    const digest12Second = ctx.avenloMemoryDigest.getPetDigest(now + 500, { maxItems: 12 })
    const digest12Float = ctx.avenloMemoryDigest.getPetDigest(now + 800, { maxItems: 12.9, windowDays: 7 })
    expect(digest12First).toHaveLength(4)
    expect(digest12Second).toBe(digest12First)
    expect(digest12Float).toBe(digest12First)
    expect(snapshotSpy).toHaveBeenCalledTimes(1)

    const digest2 = ctx.avenloMemoryDigest.getPetDigest(now + 900, { maxItems: 2 })
    const digest2Cached = ctx.avenloMemoryDigest.getPetDigest(now + 1_000, { maxItems: 2 })
    expect(digest2).toHaveLength(2)
    expect(digest2Cached).toBe(digest2)
    expect(snapshotSpy).toHaveBeenCalledTimes(2)

    // Mutating memories calls refreshDigest(), invalidating option-keyed caches cleanly
    const extra = await ui.remember(agent, '雨天喜欢听钢琴曲放松心情', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in extra || extra.record === undefined) throw new Error('expected extra memory')
    snapshotSpy.mockClear()
    const digest12Refreshed = ctx.avenloMemoryDigest.getPetDigest(Date.now(), { maxItems: 12 })
    expect(digest12Refreshed).toHaveLength(5)
    expect(snapshotSpy).toHaveBeenCalledTimes(1)

    // 4. After plugin disposal, classifyMemoryIds returns empty missingIds so teardown never triggers false wipes
    const memContextHandle = ctx.avenloMemoryContext
    await ctx.fiber.dispose()
    disposed = true
    expect(memContextHandle.getSessionLens(sid)).toBe('full')
    const afterDispose = memContextHandle.classifyMemoryIds([liveId, deletedId])
    expect(afterDispose.liveIds.size).toBe(0)
    expect(afterDispose.missingIds.size).toBe(0)
  })

  it('guards both pre-step recall and v3 enrichment on trivial utterances via shouldRunPreStepRecall', async () => {
    expect(shouldRunPreStepRecall('full', '继续')).toBe(false)
    expect(shouldRunPreStepRecall('full', '好的！')).toBe(false)
    expect(shouldRunPreStepRecall('full', 'ok')).toBe(false)
    expect(shouldRunPreStepRecall('full', '嗯')).toBe(false)
    expect(shouldRunPreStepRecall('incognito', '请帮我检查部署脚本配置')).toBe(false)
    expect(shouldRunPreStepRecall('full', '请帮我检查部署脚本配置')).toBe(true)

    const home = await makeTempDir('avenlo-mem-prestep-guard-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('prestep-guard-root'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    if (ui === undefined) throw new Error('missing avenloMemoryUi')
    const sig = new AbortController().signal

    await ui.remember(
      agent,
      '部署脚本统一通过 scripts/deploy-prod.mjs 执行蓝绿健康检查并在超时后自动回滚流量。'.repeat(3),
      'user_fact',
      'global',
      undefined,
      sig,
    )

    const sendTurn = async (text: string): Promise<void> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `pg-${String(agent.session.seq)}` },
      }))
      await agent.whenIdle()
    }
    await sendTurn('初始化工作区上下文基线')

    const recallSpy = vi.spyOn(MemoryStore.prototype, 'renderRecalledContextAsyncDetailed')
    const searchSpy = vi.spyOn(MemoryStore.prototype, 'search')
    const v3Spy = vi.spyOn(MemoryV3Companion.prototype, 'buildPreStepEnrichment')

    for (const trivial of ['继续', '好的', 'ok', '嗯']) {
      await sendTurn(trivial)
    }
    expect(recallSpy).not.toHaveBeenCalled()
    expect(searchSpy).not.toHaveBeenCalled()
    expect(v3Spy).not.toHaveBeenCalled()

    await sendTurn('请查看部署脚本蓝绿健康检查回滚配置')
    expect(recallSpy).toHaveBeenCalledTimes(1)
    expect(v3Spy).toHaveBeenCalledTimes(1)
  })

  it('caps Stage-1 exact-identifier boost to <= +0.35 so rank-9 noise cannot crush rank-0 while near-ties break cleanly', async () => {
    expect(MAX_STAGE1_EXACT_IDENT_BOOST).toBe(0.35)

    const dir = await makeTempDir('avenlo-mem-ident-cap-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const view = { sessionId: SessionId('ident-cap-sess') }
    const sig = new AbortController().signal

    // Seed 9 strong multi-term semantic records matching the main architecture query, plus 1 low-overlap rank-9 record
    // that only casually mentions ERR-504 in an unrelated legacy note.
    const primaryTexts = [
      '分布式网关连接池熔断超时重试架构规范：核心上游链路发生网关超时抖动时必须启用指数退避、半开探测与请求幂等令牌校验',
      '分布式网关连接池熔断超时重试压测指标：上游链路高并发抖动期间通过半开探测窗口限制重试风暴并监控连接池队列水位',
      '分布式网关连接池熔断超时重试故障演练：核心上游网关链路出现抖动时校验幂等令牌与指数退避恢复曲线',
      '分布式网关连接池熔断超时重试配置基线：上游网关链路半开探测阈值与连接池最大排队请求数统一走动态配置中心',
      '分布式网关连接池熔断超时重试告警分级：核心上游网关超时抖动连续触发半开探测失败时升级值班告警',
      '分布式网关连接池熔断超时重试日志字段：记录上游网关连接池排队耗时、指数退避轮次与幂等令牌哈希',
      '分布式网关连接池熔断超时重试容量规划：核心上游链路峰值流量预留百分之三十连接池冗余与半开探测预算',
      '分布式网关连接池熔断超时重试灰度策略：按租户权重分批切换上游网关连接池退避参数与幂等校验开关',
      '分布式网关连接池熔断超时重试巡检清单：每周核对上游网关链路半开探测成功率与连接池超时回收指标',
    ]
    for (const text of primaryTexts) {
      await store.remember({
        category: 'user_fact',
        domain: 'project',
        kind: 'decision',
        text,
        source: { kind: 'owner-ui', operationId: `op-${String(text.length)}-${text.slice(13, 17)}`, nature: 'reported', detail: 'seed' },
      }, view, sig, { confirmed: true, verifiedSourceText: text })
    }
    const noiseRes = await store.remember({
      category: 'user_fact',
      domain: 'project',
      kind: 'reference',
      text: '归档旧打印机维护台账：三楼行政文印室老式传真机偶尔在纸盒缺纸时屏幕闪烁提示网关代码 ERR-504 需重启电源',
      source: { kind: 'owner-ui', operationId: 'op-noise-err504', nature: 'reported', detail: 'seed' },
    }, view, sig, { confirmed: true, verifiedSourceText: '归档旧打印机维护台账：三楼行政文印室老式传真机偶尔在纸盒缺纸时屏幕闪烁提示网关代码 ERR-504 需重启电源' })
    if (noiseRes.record === undefined) throw new Error('expected noise record')

    const hits = store.search(
      '分布式网关连接池熔断超时重试 核心上游链路指数退避半开探测幂等令牌 ERR-504',
      undefined,
      5,
      view,
    )
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.id).not.toBe(noiseRes.record.id)
    expect(hits[0]?.text).toContain('分布式网关连接池熔断超时重试')

    // Exact-identifier tie-breaking among close top candidates still promotes the exact symbol match to rank 0
    const dirTie = await makeTempDir('avenlo-mem-ident-tie-')
    const tieStore = await MemoryStore.open(dirTie)
    cleanups.push(async () => { tieStore.close() })
    await tieStore.remember({
      category: 'user_fact',
      domain: 'project',
      kind: 'pitfall',
      text: '客户端类型检查配置文件编译边界说明：前端子包构建脚本单独加载基础编译选项避免打包测试目录',
      source: { kind: 'owner-ui', operationId: 'op-tie-1', nature: 'reported', detail: 'tie' },
    }, view, sig, { confirmed: true, verifiedSourceText: '客户端类型检查配置文件编译边界说明：前端子包构建脚本单独加载基础编译选项避免打包测试目录' })
    const exactTie = await tieStore.remember({
      category: 'user_fact',
      domain: 'project',
      kind: 'pitfall',
      text: '客户端类型检查配置文件 tsconfig.client.json 编译边界说明：前端子包构建单独校验浏览器目标类型',
      source: { kind: 'owner-ui', operationId: 'op-tie-2', nature: 'reported', detail: 'tie' },
    }, view, sig, { confirmed: true, verifiedSourceText: '客户端类型检查配置文件 tsconfig.client.json 编译边界说明：前端子包构建单独校验浏览器目标类型' })
    if (exactTie.record === undefined) throw new Error('expected exactTie record')
    const tieHits = tieStore.search('客户端类型检查配置文件 tsconfig.client.json 编译边界', undefined, 2, view)
    expect(tieHits[0]?.id).toBe(exactTie.record.id)
  })

  it('exempts silent-compliance behavioral rules from passive hit_unadopted circuit-breaking while keeping explicit penalties active', async () => {
    const baseRecord = (overrides: Partial<MemoryRecord>): Pick<
      MemoryRecord,
      'kind' | 'reusableKind' | 'topic' | 'tags' | 'facets' | 'proceduralSkill' | 'text'
    > => ({
      text: '普通项目模块背景记录',
      ...overrides,
    })

    expect(isSilentComplianceBehavioralRecord(baseRecord({ kind: 'feedback', text: '不要写空泛客套总结' }))).toBe(true)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ kind: 'convention', text: '统一使用单引号无分号' }))).toBe(true)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ reusableKind: 'constraint', text: '严禁读取未授权私钥文件' }))).toBe(true)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ reusableKind: 'preference', text: '偏好紧凑清晰的中文输出风格' }))).toBe(true)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ tags: ['style'], text: '代码块缩进保持两空格' }))).toBe(true)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ kind: 'reference', reusableKind: 'preference', text: '量子路由压测基准手册包含十四张附表' }))).toBe(false)
    expect(isSilentComplianceBehavioralRecord(baseRecord({ kind: 'pitfall', reusableKind: 'constraint', text: 'SQLite 锁冲突排查需先检查 WAL 检查点' }))).toBe(false)

    const dir = await makeTempDir('avenlo-mem-silent-rule-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('silent-rule-sess')
    const view = { sessionId: sid }
    const sig = new AbortController().signal

    const feedbackRec = await store.remember({
      category: 'user_fact',
      kind: 'feedback',
      text: '回答末尾不要附加客套寒暄与重复总结段落',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [1], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '回答末尾不要附加客套寒暄与重复总结段落' })
    const conventionRec = await store.remember({
      category: 'user_fact',
      domain: 'project',
      kind: 'convention',
      text: '所有 TypeScript 相对导入路径必须显式携带 .ts 后缀且不加分号',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [2], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '所有 TypeScript 相对导入路径必须显式携带 .ts 后缀且不加分号' })
    const constraintRec = await store.remember({
      category: 'user_fact',
      reusableKind: 'constraint',
      text: '严禁在错误处理分支中使用空 catch 吞掉底层异常',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [3], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '严禁在错误处理分支中使用空 catch 吞掉底层异常' })
    const preferenceRec = await store.remember({
      category: 'user_fact',
      reusableKind: 'preference',
      text: '偏好先给结论再按需展开关键推理细节的回复风格',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [4], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '偏好先给结论再按需展开关键推理细节的回复风格' })
    const styleTagRec = await store.remember({
      category: 'user_fact',
      tags: ['style'],
      text: '列表排版保持单层扁平结构',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [5], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '列表排版保持单层扁平结构' })
    const noisyReferenceRec = await store.remember({
      category: 'user_fact',
      domain: 'project',
      kind: 'reference',
      text: '旧版内部测试环境归档机器编号登记表附表七说明',
      source: { kind: 'session', sessionId: SessionId('prior-sess'), seqs: [6], detail: 'user', nature: 'reported' },
    }, view, sig, { confirmed: true, verifiedSourceText: '旧版内部测试环境归档机器编号登记表附表七说明' })

    const behavioralIds = [
      feedbackRec.record?.id,
      conventionRec.record?.id,
      constraintRec.record?.id,
      preferenceRec.record?.id,
      styleTagRec.record?.id,
    ].filter((id): id is memory.MemoryId => id !== undefined)
    expect(behavioralIds).toHaveLength(5)
    const noisyId = noisyReferenceRec.record?.id
    if (noisyId === undefined) throw new Error('expected noisy reference record')

    // Simulate 25 consecutive substantive turns where passive hit_unadopted fires
    for (let turn = 0; turn < 25; turn += 1) {
      store.recordRetrievalFeedback({
        kind: 'hit_unadopted',
        domain: 'project',
        recordIds: [...behavioralIds, noisyId],
      })
    }

    for (const id of behavioralIds) {
      expect(store.utilityScoreOf(id)).toBe(SILENT_COMPLIANCE_SOFT_FLOOR)
      expect(store.utilityScoreOf(id)).toBeGreaterThan(CORE_MEMORY_CIRCUIT_BREAK_SCORE)
    }
    expect(store.utilityScoreOf(noisyId)).toBe(UNADOPTED_UTILITY_FLOOR)
    expect(store.utilityScoreOf(noisyId)).toBeLessThanOrEqual(CORE_MEMORY_CIRCUIT_BREAK_SCORE)

    // Behavioral rules stay live in <core_memory>, whereas the noisy factual reference circuit-breaks out!
    const stableSnap = store.renderStableContextSnapshot(sid, new Set(), view, 4096)
    for (const id of behavioralIds) {
      expect(stableSnap.coreIds.has(id)).toBe(true)
    }
    expect(stableSnap.coreIds.has(noisyId)).toBe(false)

    // Explicit user correction / dismissal MUST still penalize behavioral rules without exemption
    const firstBehavioral = behavioralIds[0]
    if (firstBehavioral === undefined) throw new Error('missing firstBehavioral')
    store.recordRetrievalFeedback({ kind: 'correction_after_recall', recordIds: [firstBehavioral] })
    expect(store.utilityScoreOf(firstBehavioral)).toBe(-1.3)
    store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [firstBehavioral] })
    expect(store.utilityScoreOf(firstBehavioral)).toBe(-1.8)
  })

  it('invalidates cached getPetDigest across all option keys on setCautious/propose/cue revisions and isolates read-only dismissal writes without unhandled rejections', async () => {
    const home = await makeTempDir('avenlo-mem-cautious-digest-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('cautious-digest-root'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    if (ui === undefined) throw new Error('missing avenloMemoryUi')
    const sig = new AbortController().signal

    const approved = await ui.remember(agent, '周末喜欢在阳台冲泡桂花乌龙茶休息', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in approved || approved.record === undefined) throw new Error('expected approved memory')
    const cue = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
      petId: 'momo',
      userText: '约定明天继续一起看 Rust 异步调度源码',
    })
    expect(cue?.kind).toBe('promise')

    const now = Date.now()
    const defaultBefore = ctx.avenloMemoryDigest.getPetDigest(now)
    const max12Before = ctx.avenloMemoryDigest.getPetDigest(now, { maxItems: 12 })
    expect(defaultBefore.some(item => item.id.startsWith('cue:'))).toBe(true)
    expect(max12Before.some(item => item.id.startsWith('cue:'))).toBe(true)

    const subscriberPushes: (readonly memory.MemoryPetDigestItem[])[] = []
    ctx.avenloMemoryDigest.subscribe((items) => {
      subscriberPushes.push(items)
    })

    // Toggling cautious mode ON must IMMEDIATELY hide unapproved cues on BOTH cached default key and cached { maxItems: 12 } key!
    await ui.setCautious(agent, true, sig)
    expect(subscriberPushes.length).toBeGreaterThanOrEqual(1)
    expect(subscriberPushes.at(-1)?.some(item => item.id.startsWith('cue:'))).toBe(false)

    const defaultDuringCautious = ctx.avenloMemoryDigest.getPetDigest(now + 100)
    const max12DuringCautious = ctx.avenloMemoryDigest.getPetDigest(now + 100, { maxItems: 12 })
    expect(defaultDuringCautious.some(item => item.id.startsWith('cue:'))).toBe(false)
    expect(max12DuringCautious.some(item => item.id.startsWith('cue:'))).toBe(false)
    expect(defaultDuringCautious.some(item => item.id === approved.record?.id)).toBe(true)
    expect(max12DuringCautious.some(item => item.id === approved.record?.id)).toBe(true)

    // Toggling cautious mode OFF immediately restores cue visibility across option keys
    await ui.setCautious(agent, false, sig)
    expect(ctx.avenloMemoryDigest.getPetDigest(now + 200).some(item => item.id.startsWith('cue:'))).toBe(true)
    expect(ctx.avenloMemoryDigest.getPetDigest(now + 200, { maxItems: 12 }).some(item => item.id.startsWith('cue:'))).toBe(true)

    // Direct 5-tuple composite revision key check on MemoryStore
    const standaloneDir = await makeTempDir('avenlo-mem-rev-tuple-')
    const standaloneStore = await MemoryStore.open(standaloneDir)
    cleanups.push(async () => { standaloneStore.close() })
    const rev0 = standaloneStore.getPetDigestRevision()
    await standaloneStore.recordEphemeralCue({ petId: 'momo', userText: '约定周末一起复盘编译器优化' })
    const revAfterCue = standaloneStore.getPetDigestRevision()
    expect(revAfterCue).not.toBe(rev0)
    await standaloneStore.propose({
      category: 'user_fact',
      text: '约定周末一起复盘编译器优化',
      source: { sessionId: SessionId('s-prop'), seqs: [1], detail: 'draft', nature: 'reported' },
    })
    const revAfterPropose = standaloneStore.getPetDigestRevision()
    expect(revAfterPropose).not.toBe(revAfterCue)

    // Read-only / blocked ripple-dismissals.json write produces ZERO unhandled promise rejections
    const v3Dir = await makeTempDir('avenlo-mem-v3-readonly-')
    await mkdir(join(v3Dir, 'ripple-dismissals.json'), { recursive: true })
    const v3 = new MemoryV3Companion(v3Dir)
    cleanups.push(async () => { v3.close() })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      expect(v3.dismissRippleAlert('alert-readonly-1')).toBe(true)
      expect(v3.dismissRippleAlert('alert-readonly-2')).toBe(true)
      await new Promise(r => setTimeout(r, 40))
      await expect(v3.flushDismissals()).resolves.toBeUndefined()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
