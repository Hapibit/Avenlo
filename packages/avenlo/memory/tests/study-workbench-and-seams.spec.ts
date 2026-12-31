/**
 * 个性化学习助手 Phase 1 核心缝隙（S1/S2/S8）与 Study Workbench / Escape Hatch 回归测试。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { MemoryHost } from '../src/approval.ts'
import { BudgetLedger } from '../src/budget-ledger.ts'
import { inferMemoryMetadata } from '../src/confirmation-policy.ts'
import { refundStudyAuxBudget, reserveStudyAuxBudget } from '../src/study-budget.ts'
import { closeCoreDb } from '../src/core-db.ts'
import {
  advanceFsrsState, computeFsrsRetrievability, computeStudyReviewUrgency, isFsrsTrackedStudyRecord,
} from '../src/fsrs.ts'
import type { PendingRootDelta, RootCoreProjection } from '../src/index-prestep-helpers.ts'
import { registerMemoryPreStepHook } from '../src/index-prestep-hook.ts'
import type { SubagentProjection, TurnAdoptionSignal } from '../src/index-services.ts'
import { MemoryUiRemote } from '../src/remote.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { applyStudyReviewInDocument } from '../src/store-lifecycle.ts'
import { buildStudyWorkbenchOverview, findMatchingStudyRecord } from '../src/study-overview.ts'
import { registerMemoryTools, STANDARD_CORE_MEMORY_TOOLS } from '../src/tools.ts'
import type { MemoryId, MemoryRecord } from '../src/types.ts'

const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

class PreStepNoopAdapter extends LlmAdapter {
  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createStudyFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'avenlo-study-seams-'))
  disposers.push(async () => {
    closeRuntimeDb(directory)
    closeCoreDb(directory)
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep + 'avenlo-study-seams-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(directory, { recursive: true, force: true })
  })
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  ctx.llm.registerAdapter(['mock'], new PreStepNoopAdapter())
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('study-seams-root'), { provider: 'mock', model: 'mock' })

  const lifetime = new AbortController()
  const store = await MemoryStore.open(directory)
  disposers.push(async () => {
    lifetime.abort()
    store.close()
  })
  const host = new MemoryHost(store, async () => { throw new Error('unexpected question') })
  new MemoryUiRemote(ctx, store, host, lifetime.signal)

  const invocation: RemoteInvocation = {
    request: { namespace: 'avenloMemory', method: 'getOwnerStudyOverview', args: {} },
    service: 'avenloMemoryUi',
    peer: {
      id: 'study-owner-peer' as PeerId,
      ctx,
      principal: { kind: 'owner' },
      interactions: 'answer',
      signal: new AbortController().signal,
      dispose: async () => {},
    },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
    }),
  }
  const remote = ctx.extend({ invocation }).avenloMemoryUi
  return { directory, ctx, agent, store, host, remote, lifetime }
}

const sig = (): AbortSignal => new AbortController().signal

function makeToolExec(agent: Agent, name: string, args: unknown): ToolRunContext {
  const callId = ToolCallId(`call-${name}`)
  return {
    name,
    callId,
    rootCallId: callId,
    token: Symbol(name) as ToolExecutionToken,
    arguments: args,
    agent,
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

describe('Personalized Learning Assistant Phase 1 seams & Study Workbench', () => {
  it('S1: maps aha explain reaction to reviewed_concept tracked by FSRS-6 and visible in getOwnerStudyOverview', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-10T09:00:00.000Z')
    vi.setSystemTime(t0)

    const { remote, store, agent } = await createStudyFixture()
    const longDetail = '通过画递归树终于明白为什么最优子结构和重叠子问题结合记忆化搜索可以把指数时间降到多项式，并理解状态转移方程的初始化边界条件。'
    expect(longDetail.length).toBeGreaterThan(60)
    expect(longDetail.length).toBeLessThanOrEqual(160)

    const ahaRes = await remote.recordExplainReaction(agent, {
      kind: 'aha',
      topic: '动态规划最优子结构',
      detail: longDetail,
    }, sig())
    expect(ahaRes.updatedRecordId).toBeDefined()
    expect(ahaRes.queuedCue).toBe(false)

    const rec = store.get(ahaRes.updatedRecordId!)
    expect(rec).toBeDefined()
    expect(rec?.domain).toBe('study')
    expect(rec?.kind).toBe('reviewed_concept')
    expect(rec?.mastery).toBe('reviewing')
    expect(rec?.text).toContain(longDetail)
    expect(rec?.fsrs).toBeDefined()
    expect(isFsrsTrackedStudyRecord(rec!)).toBe(true)

    const overview = await remote.getOwnerStudyOverview(20, sig())
    expect(overview.counts.totalTracked).toBe(1)
    expect(overview.counts.reviewing).toBe(1)
    expect(overview.allItems.some(item => item.id === rec!.id && item.kind === 'reviewed_concept')).toBe(true)

    // Structured outcome on existing record advances FSRS (wrong -> 1, skipped -> 2, partial -> 3, correct -> 4)
    vi.setSystemTime(t0 + 24 * 3_600_000)
    await remote.recordExplainReaction(agent, {
      kind: 'explored',
      conceptId: rec!.id,
      topic: '动态规划最优子结构',
      outcome: 'correct',
    }, sig())
    const afterCorrect = store.get(rec!.id)
    expect(afterCorrect?.fsrs?.reps).toBe(1)
    expect(afterCorrect?.fsrs?.verifiedIntervals).toBe(1)
  })

  it('S1: maps confused/wrong with errorTag and sourceRef to misconception and preserves fields across reload', async () => {
    const { directory, remote, store, agent } = await createStudyFixture()

    const res = await remote.recordExplainReaction(agent, {
      kind: 'confused',
      topic: '二分查找闭区间',
      outcome: 'wrong',
      errorTag: '边界条件漏写等号',
      detail: '循环条件写成 left < right 导致漏查最后一个元素',
      sourceRef: {
        libraryId: 'lib-algo',
        path: 'notes/binary-search.md',
        title: '二分查找讲义',
        page: 12,
        startLine: 45,
        nodeId: 'node-bs-1',
      },
      graphFilePath: 'graphs/binary-search.avenlo.json',
    }, sig())

    expect(res.updatedRecordId).toBeDefined()
    const created = store.get(res.updatedRecordId!)
    expect(created?.kind).toBe('misconception')
    expect(created?.mastery).toBe('weak')
    expect(created?.errorTag).toBe('边界条件漏写等号')
    expect(created?.sourceRef).toEqual({
      libraryId: 'lib-algo',
      path: 'notes/binary-search.md',
      title: '二分查找讲义',
      page: 12,
      startLine: 45,
      nodeId: 'node-bs-1',
      graphFilePath: 'graphs/binary-search.avenlo.json',
    })
    expect(isFsrsTrackedStudyRecord(created!)).toBe(true)

    const overview = await remote.getOwnerStudyOverview(20, sig())
    expect(overview.misconceptions).toHaveLength(1)
    expect(overview.misconceptions[0]?.errorTag).toBe('边界条件漏写等号')
    expect(overview.misconceptions[0]?.sourceRef?.path).toBe('notes/binary-search.md')

    // Reopen store from SQLite to confirm durable.ts preserves errorTag & sourceRef cleanly
    store.close()
    closeRuntimeDb(directory)
    closeCoreDb(directory)
    const reopened = await MemoryStore.open(directory)
    disposers.push(async () => { reopened.close() })
    const reloaded = reopened.get(res.updatedRecordId!)
    expect(reloaded?.kind).toBe('misconception')
    expect(reloaded?.errorTag).toBe('边界条件漏写等号')
    expect(reloaded?.sourceRef?.graphFilePath).toBe('graphs/binary-search.avenlo.json')
    expect(reloaded?.sourceRef?.page).toBe(12)
  })

  it('S2: avenlo_memory_search({ query: "", due_study_only: true }) returns FSRS due items without adding a new tool', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-01T08:00:00.000Z')
    vi.setSystemTime(t0)

    const { agent, store, host, lifetime, remote } = await createStudyFixture()
    expect(STANDARD_CORE_MEMORY_TOOLS.size).toBe(7)

    const disposeTools = registerMemoryTools(
      agent,
      store,
      host,
      lifetime.signal,
      async () => ({ events: [], [Symbol.dispose]() {} }),
      { toolFilter: 'core' },
    )
    disposers.push(async () => { disposeTools() })

    await remote.recordExplainReaction(agent, {
      kind: 'confused',
      topic: '闭包变量捕获',
      errorTag: '循环内共享 var 绑定',
      sourceRef: { path: 'notes/js-closure.md', startLine: 18 },
    }, sig())
    await remote.recordExplainReaction(agent, {
      kind: 'aha',
      topic: 'TCP 三次握手',
    }, sig())

    // Advance 5 days so both items are due now
    vi.setSystemTime(t0 + 5 * 86_400_000)

    const searchTool = agent.ctx.tools.get('avenlo_memory_search', agent)
    expect(searchTool).toBeDefined()
    const rawResult = await searchTool!.execute(
      { query: '', due_study_only: true, limit: 10 },
      makeToolExec(agent, 'avenlo_memory_search', { query: '', due_study_only: true, limit: 10 }),
    ) as {
      readonly result: string
      readonly records: readonly {
        readonly id: string
        readonly retrievability?: number
        readonly urgency?: number
        readonly nextReviewAt?: string
        readonly errorTag?: string
        readonly sourceRef?: { readonly path?: string; readonly startLine?: number }
      }[]
    }

    expect(rawResult.records.length).toBe(2)
    const closure = rawResult.records.find(r => r.errorTag === '循环内共享 var 绑定')
    expect(closure).toBeDefined()
    expect(closure?.retrievability).toBeTypeOf('number')
    expect(closure?.urgency).toBeGreaterThan(0)
    expect(closure?.nextReviewAt).toBeTypeOf('string')
    expect(closure?.sourceRef).toEqual({ path: 'notes/js-closure.md', startLine: 18 })

    const parsedJson = JSON.parse(rawResult.result) as { readonly reason: string; readonly records: readonly unknown[] }
    expect(parsedJson.reason).toBe('due-study-queue')
    expect(parsedJson.records).toHaveLength(2)

    // Query-only filter narrows due_study_only results cleanly too (without needing topic param)
    const queryFilteredResult = await searchTool!.execute(
      { query: '握手', due_study_only: true, limit: 5 },
      makeToolExec(agent, 'avenlo_memory_search', { query: '握手', due_study_only: true, limit: 5 }),
    ) as { readonly records: readonly { readonly text: string }[] }
    expect(queryFilteredResult.records).toHaveLength(1)
    expect(queryFilteredResult.records[0]?.text).toContain('TCP 三次握手')

    // Topic filter narrows due_study_only results cleanly
    const filteredResult = await searchTool!.execute(
      { query: '', due_study_only: true, topic: '握手', limit: 5 },
      makeToolExec(agent, 'avenlo_memory_search', { query: '', due_study_only: true, topic: '握手', limit: 5 }),
    ) as { readonly records: readonly { readonly text: string }[] }
    expect(filteredResult.records).toHaveLength(1)
    expect(filteredResult.records[0]?.text).toContain('TCP 三次握手')
  })

  it('S2: pre-step hook injects <study_review_due> in study presets and on explicit review cues in non-study sessions', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-01T08:00:00.000Z')
    vi.setSystemTime(t0)

    const { ctx, agent, store, remote, lifetime } = await createStudyFixture()
    const presetAgents = new Map<string, Agent>()
    for (const preset of ['study-scaffold', 'study-socratic', 'super-agent', 'standard', 'chat'] as const) {
      const handle = await ctx.agents.create({
        sessionId: SessionId(`study-seams-${preset}`),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { agentPreset: preset },
      })
      disposers.push(() => handle.dispose())
      presetAgents.set(preset, handle.agent)
    }

    await remote.recordExplainReaction(agent, {
      kind: 'confused',
      topic: '贝叶斯公式后验概率',
      errorTag: '先验与似然混淆',
    }, sig())
    vi.setSystemTime(t0 + 4 * 86_400_000)

    let capturedTexts: string[] = []
    ctx.on('agent/pre-step', async (_payload, next): Promise<PreStepDecision> => {
      const inner = await next()
      if (inner.kind === 'enter') {
        capturedTexts = inner.messages.flatMap(msg =>
          msg.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text),
        )
        return { kind: 'reject' }
      }
      return inner
    })

    registerMemoryPreStepHook({
      ctx,
      store,
      pluginName: 'avenlo-memory',
      lifetimeSignal: lifetime.signal,
      maxRecentBytes: 4096,
      getVisibleSeqs: () => new Set<number>(),
      syncWorkspaceAnchors: () => {},
      subagentProjections: new Map<Agent, SubagentProjection>(),
      rootCoreProjections: new Map<SessionId, RootCoreProjection>(),
      pendingRootDeltaCommits: new Map<SessionId, PendingRootDelta>(),
      lastZeroHitPreRecall: new Map<SessionId, { readonly query: string; readonly at: number }>(),
      pendingTurnRecalledIdsBySession: new Map<SessionId, readonly MemoryId[]>(),
      turnAdoptionSignals: new Map<SessionId, TurnAdoptionSignal>(),
      sessionRecallTexts: new Map<SessionId, Map<number, readonly string[]>>(),
      hydratedRecallSessions: new Set<SessionId>(),
      recordRecallCache: () => {},
      recordSessionSearchHits: () => {},
      addHelpfulCandidates: () => {},
      trackInFlight: task => task,
    })

    // Pure engineering and ambiguous turns must NEVER inject <study_review_due> in non-study presets
    const nonStudyTurns = [
      '帮我拆一下函数',
      'fix this race condition',
      'pnpm run test 报错了',
      '帮我修一下这个 TypeScript API 构建报错',
      '今天天气不错，顺便聊聊周末安排',
    ]
    for (const preset of ['super-agent', 'standard', 'chat'] as const) {
      const target = presetAgents.get(preset)!
      for (const prompt of nonStudyTurns) {
        capturedTexts = []
        target.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
        await target.whenIdle()
        expect(capturedTexts.some(text => text.includes('<study_review_due>')), `${preset}: ${prompt}`).toBe(false)
      }
    }

    // Open-domain study topics inject <study_review_due> directly inside dedicated study presets (no regex gate)
    const openDomainStudyTurns = [
      'Explain Rust borrow checker lifetimes',
      '宏观经济学里的 IS-LM 曲线怎么推导',
    ]
    for (const preset of ['study-scaffold', 'study-socratic'] as const) {
      const target = presetAgents.get(preset)!
      for (const prompt of openDomainStudyTurns) {
        capturedTexts = []
        target.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
        await target.whenIdle()
        expect(capturedTexts.some(text => text.includes('<study_review_due>') && text.includes('先验与似然混淆')), `${preset}: ${prompt}`).toBe(true)
      }
    }

    // Engineering/everyday prompts containing bare "review", "study", "mistake", or "薄弱环节"
    // must NEVER trigger <study_review_due> in ordinary non-study presets.
    const falsePositiveEngineeringTurns = [
      'please review this PR',
      'write a short case study for our architecture doc',
      'did I make a mistake in this regex?',
      '帮我排查这个服务的薄弱环节',
    ]
    for (const preset of ['super-agent', 'standard', 'chat'] as const) {
      const target = presetAgents.get(preset)!
      for (const prompt of falsePositiveEngineeringTurns) {
        capturedTexts = []
        target.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
        await target.whenIdle()
        expect(capturedTexts.some(text => text.includes('<study_review_due>')), `no false-positive ${preset}: ${prompt}`).toBe(false)
      }
    }

    // Explicit review/quiz requests DO inject <study_review_due> across both study and non-study presets
    for (const preset of ['super-agent', 'standard', 'chat', 'study-scaffold', 'study-socratic'] as const) {
      const target = presetAgents.get(preset)!
      capturedTexts = []
      target.followup(createUserMessage({ content: [{ type: 'text', text: '先帮我复习一下这个项目的 SQL mistake' }], source: { kind: 'user' } }))
      await target.whenIdle()
      expect(capturedTexts.some(text => text.includes('<study_review_due>') && text.includes('先验与似然混淆')), preset).toBe(true)
    }

    // Implicit study-domain questions (no explicit review keyword) inject only inside dedicated study presets
    const implicitStudyTurn = '帮我理解概率论里的条件概率公式'
    for (const preset of ['super-agent', 'standard', 'chat'] as const) {
      const target = presetAgents.get(preset)!
      capturedTexts = []
      target.followup(createUserMessage({ content: [{ type: 'text', text: implicitStudyTurn }], source: { kind: 'user' } }))
      await target.whenIdle()
      expect(capturedTexts.some(text => text.includes('<study_review_due>')), `implicit non-study ${preset}`).toBe(false)
    }
    for (const preset of ['study-scaffold', 'study-socratic'] as const) {
      const target = presetAgents.get(preset)!
      capturedTexts = []
      target.followup(createUserMessage({ content: [{ type: 'text', text: implicitStudyTurn }], source: { kind: 'user' } }))
      await target.whenIdle()
      expect(capturedTexts.some(text => text.includes('<study_review_due>')), `implicit study ${preset}`).toBe(true)
    }
  })

  it('P0-5: with-session recordExplainReaction(escapeHatch: true) bypasses cautious mode and matches sessionless escape-hatch FSRS-6 semantics', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-20T09:00:00.000Z')
    vi.setSystemTime(t0)

    const { remote, store, agent } = await createStudyFixture()
    const cautiousPlan = await remote.prepareOwner({ kind: 'cautious', enabled: true }, sig())
    await remote.commitOwner(cautiousPlan.id, sig())
    expect(store.cautious()).toBe(true)

    // Even with outcome: 'partial' and cautious: true, escapeHatch: true creates an active weak card rated 1 due in ~24h
    const sessionEsc = await remote.recordExplainReaction(agent, {
      kind: 'confused',
      outcome: 'partial',
      escapeHatch: true,
      topic: '特征值分解几何意义',
      detail: '旋转加缩放的主轴直觉还不稳',
      errorTag: '特征向量方向搞反',
      sourceRef: { path: 'notes/linear.md', page: 7 },
    }, sig())
    expect(sessionEsc.queuedCue).toBe(false)
    expect(sessionEsc.updatedRecordId).toBeDefined()

    const card = store.get(sessionEsc.updatedRecordId!)
    expect(card).toBeDefined()
    expect(card?.status).toBe('active')
    expect(card?.domain).toBe('study')
    expect(card?.kind).toBe('misconception')
    expect(card?.mastery).toBe('weak')
    expect(card?.trustTier).toBe('T0_OWNER')
    expect(card?.fsrs?.lapses).toBe(1)
    expect(card?.fsrs?.reps).toBe(0)
    const sessionDelayMs = Date.parse(card!.fsrs!.nextReviewAt) - t0
    expect(sessionDelayMs).toBeGreaterThanOrEqual(23 * 3_600_000)
    expect(sessionDelayMs).toBeLessThanOrEqual(25 * 3_600_000)

    // Compare directly against sessionless enqueueStudyEscapeHatch on a parallel topic
    const ownerEsc = await remote.enqueueStudyEscapeHatch({
      topic: '奇异值分解几何意义',
      detail: '左奇异向量与右奇异向量对应关系',
      errorTag: '矩阵维度转置出错',
      sourceRef: { path: 'notes/linear.md', page: 9 },
    }, sig())
    const ownerCard = store.get(ownerEsc.recordId)
    expect(ownerCard?.mastery).toBe(card?.mastery)
    expect(ownerCard?.trustTier).toBe(card?.trustTier)
    expect(ownerCard?.fsrs?.lapses).toBe(card?.fsrs?.lapses)
    expect(ownerCard?.fsrs?.difficulty).toBe(card?.fsrs?.difficulty)
    expect(ownerCard?.fsrs?.stabilityDays).toBe(card?.fsrs?.stabilityDays)
    expect(ownerCard?.fsrs?.nextReviewAt).toBe(card?.fsrs?.nextReviewAt)

    // Re-triggering escapeHatch: true on the existing card overrides outcome: 'correct' with rating=1 (Again)
    vi.setSystemTime(t0 + 2 * 3_600_000)
    const second = await remote.recordExplainReaction(agent, {
      kind: 'confused',
      outcome: 'correct',
      escapeHatch: true,
      topic: '特征值分解几何意义',
    }, sig())
    expect(second.queuedCue).toBe(false)
    expect(second.updatedRecordId).toBe(sessionEsc.updatedRecordId)
    const updatedCard = store.get(sessionEsc.updatedRecordId!)
    expect(updatedCard?.mastery).toBe('weak')
    expect(updatedCard?.fsrs?.reps).toBe(1)
    expect(updatedCard?.fsrs?.lapses).toBe(1)
    expect(updatedCard?.fsrs?.stabilityDays).toBe(0.5)
    const repeatDelayMs = Date.parse(updatedCard!.fsrs!.nextReviewAt) - (t0 + 2 * 3_600_000)
    expect(repeatDelayMs).toBeGreaterThanOrEqual(23 * 3_600_000)
    expect(repeatDelayMs).toBeLessThanOrEqual(25 * 3_600_000)
  })

  it('S8: omits dead idx_memories_study_next_review expression index and enforces isolated study sub-budget', async () => {
    const { directory, store, remote } = await createStudyFixture()
    await remote.enqueueStudyEscapeHatch({ topic: '索引初始化验证' }, sig())
    const indexRow = store.getCoreDb().withRead(db =>
      db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_study_next_review'").get() as
        | { name?: string; sql?: string }
        | undefined,
    undefined)
    expect(indexRow).toBeUndefined()

    // Dedicated study sub-budget (25k tokens / 20 calls) never starves global bg:aux and rolls back atomically
    const ledger = new BudgetLedger({ inMemoryOnly: true })
    const now = Date.parse('2026-12-10T10:00:00.000Z')
    const first = reserveStudyAuxBudget({ ledger, estimatedTokens: 20_000, creditId: 'study-job-1', now })
    expect(first.allowed).toBe(true)
    expect(first.studyTokens.remaining).toBe(5_000)
    expect(first.studyCalls?.remaining).toBe(19)
    expect(first.globalAux?.remaining).toBe(130_000)

    // Exceeding study 25k token cap blocks study job while leaving global bg:aux intact
    const overToken = reserveStudyAuxBudget({ ledger, estimatedTokens: 6_000, creditId: 'study-job-2', now })
    expect(overToken.allowed).toBe(false)
    expect(overToken.blockedBy).toBe('study-tokens')
    expect(ledger.getBudgetSnapshot(first.globalWindow).windows[0]?.used).toBe(20_000)

    // Exceeding call limit rolls back token charge atomically on a 1-call-capped ledger
    const callCapLedger = new BudgetLedger({ inMemoryOnly: true })
    const singleCall = reserveStudyAuxBudget({ ledger: callCapLedger, estimatedTokens: 1_000, callLimit: 1, creditId: 'study-cap-1', now })
    expect(singleCall.allowed).toBe(true)
    const overCalls = reserveStudyAuxBudget({ ledger: callCapLedger, estimatedTokens: 1_000, callLimit: 1, creditId: 'study-cap-2', now })
    expect(overCalls.allowed).toBe(false)
    expect(overCalls.blockedBy).toBe('study-calls')
    expect(callCapLedger.getBudgetSnapshot(singleCall.tokenWindow).windows[0]?.used).toBe(1_000)

    // Refund requires exact matching committed creditId (rejects unknown/uncommitted keys cleanly)
    expect(refundStudyAuxBudget({ ledger, estimatedTokens: 20_000, creditId: 'study-job-uncommitted', now })).toBe(false)
    expect(refundStudyAuxBudget({ ledger, estimatedTokens: 20_000, creditId: 'study-job-1', now })).toBe(true)
    expect(refundStudyAuxBudget({ ledger, estimatedTokens: 20_000, creditId: 'study-job-1', now })).toBe(false)
    expect(ledger.getBudgetSnapshot(first.tokenWindow).windows[0]?.used).toBe(0)
    expect(ledger.getBudgetSnapshot(first.callsWindow).windows[0]?.used).toBe(0)
    expect(ledger.getBudgetSnapshot(first.globalWindow).windows[0]?.used).toBe(0)

    // P1-1 atomic retry lock: failed global-aux reserve leaves zero orphan am_credit keys so retry deducts properly
    const retryLedger = new BudgetLedger({ directory, coreDb: store.getCoreDb() })
    const retryDay = Date.parse('2026-12-11T10:00:00.000Z')
    const blocked = reserveStudyAuxBudget({
      ledger: retryLedger, estimatedTokens: 2_000, globalTokenGrant: 1_000, creditId: 'retry-job-1', now: retryDay,
    })
    expect(blocked.allowed).toBe(false)
    expect(blocked.blockedBy).toBe('global-aux')
    expect(retryLedger.getBudgetSnapshot(blocked.tokenWindow).windows[0]?.used).toBe(0)
    expect(retryLedger.getBudgetSnapshot(blocked.callsWindow).windows[0]?.used).toBe(0)
    expect(retryLedger.getBudgetSnapshot(blocked.globalWindow).windows[0]?.used).toBe(0)
    // Refunding the failed job must be rejected (no cross-task over-refund)
    expect(refundStudyAuxBudget({ ledger: retryLedger, estimatedTokens: 2_000, creditId: 'retry-job-1', now: retryDay })).toBe(false)
    // Grant global headroom and retry with the SAME creditId -> must deduct all 3 windows (zero bypass)
    retryLedger.grant(blocked.globalWindow, 10_000, 150_000, 'topup-retry-1')
    const retried = reserveStudyAuxBudget({
      ledger: retryLedger, estimatedTokens: 2_000, creditId: 'retry-job-1', now: retryDay,
    })
    expect(retried.allowed).toBe(true)
    expect(retried.deduplicated).toBe(false)
    expect(retryLedger.getBudgetSnapshot(retried.tokenWindow).windows[0]?.used).toBe(2_000)
    expect(retryLedger.getBudgetSnapshot(retried.callsWindow).windows[0]?.used).toBe(1)
    expect(retryLedger.getBudgetSnapshot(retried.globalWindow).windows[0]?.used).toBe(2_000)
    // Third call with same creditId deduplicates cleanly without double-charging
    const deduped = reserveStudyAuxBudget({
      ledger: retryLedger, estimatedTokens: 2_000, creditId: 'retry-job-1', now: retryDay,
    })
    expect(deduped.allowed).toBe(true)
    expect(deduped.deduplicated).toBe(true)
    expect(retryLedger.getBudgetSnapshot(retried.tokenWindow).windows[0]?.used).toBe(2_000)
  })

  it('Escape Hatch: schedules ~24h FSRS review, merges duplicates, rejects secrets, and updates getOwnerStudyOverview', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-15T10:00:00.000Z')
    vi.setSystemTime(t0)

    const { remote } = await createStudyFixture()

    await expect(remote.enqueueStudyEscapeHatch({
      topic: 'sk-1234567890abcdef123456',
    }, sig())).rejects.toThrow(/密钥|敏感/u)

    const first = await remote.enqueueStudyEscapeHatch({
      topic: '快速排序分区不变量',
      detail: '总忘记基准值归位后左右子区间的下标边界',
      errorTag: '基准归位下标错位',
      sourceRef: { path: 'notes/quicksort.md', page: 3 },
    }, sig())

    expect(first.created).toBe(true)
    const delayMs = Date.parse(first.nextReviewAt) - t0
    expect(delayMs).toBeGreaterThanOrEqual(23 * 3_600_000)
    expect(delayMs).toBeLessThanOrEqual(25 * 3_600_000)
    expect(first.retrievability).toBeCloseTo(1, 2)

    // Right now: tracked, weak/misconception, fadingSoon (due within 48h), not yet overdue
    const nowOverview = await remote.getOwnerStudyOverview(20, sig())
    expect(nowOverview.counts.totalTracked).toBe(1)
    expect(nowOverview.counts.weakOrMisconception).toBe(1)
    expect(nowOverview.counts.fadingSoon).toBe(1)
    expect(nowOverview.counts.dueNow).toBe(0)
    expect(nowOverview.topics).toHaveLength(1)
    expect(nowOverview.topics[0]?.topic).toBe('快速排序分区不变量')

    // Re-triggering escape hatch for same topic merges instead of creating a duplicate
    const merged = await remote.enqueueStudyEscapeHatch({
      topic: '快速排序分区不变量',
      detail: '再次卡在 partition 循环退出条件',
    }, sig())
    expect(merged.created).toBe(false)
    expect(merged.recordId).toBe(first.recordId)

    // Tomorrow (+24h): caught immediately by dueItems in getOwnerStudyOverview
    vi.setSystemTime(t0 + 24 * 3_600_000)
    const tomorrowOverview = await remote.getOwnerStudyOverview(20, sig())
    expect(tomorrowOverview.counts.totalTracked).toBe(1)
    expect(tomorrowOverview.counts.dueNow).toBe(1)
    expect(tomorrowOverview.dueItems[0]?.id).toBe(first.recordId)
    expect(tomorrowOverview.dueItems[0]?.errorTag).toBe('基准归位下标错位')
    expect(tomorrowOverview.dueItems[0]?.sourceRef?.path).toBe('notes/quicksort.md')
    expect(tomorrowOverview.dueItems[0]?.retentionBand).toBe('critical')
    expect(nowOverview.allItems[0]?.retentionBand).toBe('fading')
  })

  it('F1/F2/F3/F11: aggregates duplicate batch windows, enforces reserved spec cap and replay equality, and skips burning refundKey on no-op', async () => {
    const { directory, store } = await createStudyFixture()
    const memLedger = new BudgetLedger({ inMemoryOnly: true })
    const dupMem = memLedger.reserveBatch([
      { window: 'dup-w', cost: 6, defaultGrant: 10 },
      { window: 'dup-w', cost: 6, defaultGrant: 10 },
    ], 'dup-mem-1')
    expect(dupMem.allowed).toBe(false)
    expect(memLedger.getBudgetSnapshot('dup-w').windows[0]?.used).toBe(0)

    const dupMemOk = memLedger.reserveBatch([
      { window: 'dup-charge', cost: 4, defaultGrant: 10 },
      { window: 'dup-charge', cost: 5, defaultGrant: 10 },
    ], 'dup-mem-2')
    expect(dupMemOk.allowed).toBe(true)
    expect(memLedger.getBudgetSnapshot('dup-charge').windows[0]?.used).toBe(9)

    // F11: replay with mismatched spec fails closed
    expect(memLedger.reserveBatch([{ window: 'dup-charge', cost: 1 }], 'dup-mem-2')).toMatchObject({
      allowed: false,
      deduplicated: false,
      reason: 'credit-key-spec-mismatch',
    })
    // Replay with equivalent aggregated spec deduplicates cleanly
    expect(memLedger.reserveBatch([
      { window: 'dup-charge', cost: 3 },
      { window: 'dup-charge', cost: 6 },
    ], 'dup-mem-2')).toMatchObject({ allowed: true, deduplicated: true })

    // F2 + F3: SQLite batch reserve/refund enforces duplicate aggregation, cap by reserved spec, and no-op refund safety
    const sqlLedger = new BudgetLedger({ directory, coreDb: store.getCoreDb() })
    const dupSql = sqlLedger.reserveBatch([
      { window: 'sql-dup', cost: 6, defaultGrant: 10 },
      { window: 'sql-dup', cost: 6, defaultGrant: 10 },
    ], 'dup-sql-1')
    expect(dupSql.allowed).toBe(false)
    expect(sqlLedger.getBudgetSnapshot('sql-dup').windows[0]?.used).toBe(0)

    sqlLedger.grant('sql-shared', 50_000, 50_000, 'seed-shared')
    sqlLedger.reserveBatch([{ window: 'sql-shared', cost: 10_000 }], 'job-other')
    sqlLedger.reserveBatch([{ window: 'sql-shared', cost: 2_000 }], 'job-small')

    // F11 SQLite replay mismatch
    expect(sqlLedger.reserveBatch([{ window: 'sql-shared', cost: 9_000 }], 'job-small')).toMatchObject({
      allowed: false,
      deduplicated: false,
      reason: 'credit-key-spec-mismatch',
    })

    // F3: attempting refund on unreserved window returns false and must NOT burn refund-batch:job-small
    expect(sqlLedger.refundBatch([{ window: 'sql-unreserved', amount: 2_000 }], 'job-small')).toBe(false)
    expect(sqlLedger.getBudgetSnapshot('sql-shared').windows[0]?.used).toBe(12_000)

    // F2: inflated refund amount is capped strictly at reserved 2_000 (cannot wipe job-other's 10_000)
    expect(sqlLedger.refundBatch([{ window: 'sql-shared', amount: 20_000 }], 'job-small')).toBe(true)
    expect(sqlLedger.getBudgetSnapshot('sql-shared').windows[0]?.used).toBe(10_000)
    // Second valid refund is blocked once applied === true recorded refund-batch:job-small
    expect(sqlLedger.refundBatch([{ window: 'sql-shared', amount: 2_000 }], 'job-small')).toBe(false)
  })

  it('F7/F8/F9/F10/B7: guards NaN FSRS, filters >20 due cards before slicing, fixes matching & whitespace title, removes Chinese regexes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.parse('2026-12-01T08:00:00.000Z')
    vi.setSystemTime(t0)

    // F7: NaN/Infinity FSRS values never throw RangeError or leak NaN / misclassify weak as strong
    const badFsrs = {
      difficulty: Number.NaN,
      stabilityDays: Number.NaN,
      lastReviewedAt: new Date(t0).toISOString(),
      nextReviewAt: new Date(t0 + 7 * 86_400_000).toISOString(),
      reps: 1,
      lapses: 0,
      verifiedIntervals: 0,
    }
    expect(Number.isFinite(computeFsrsRetrievability(badFsrs, t0))).toBe(true)
    expect(Number.isFinite(computeStudyReviewUrgency(badFsrs, t0, Number.NaN))).toBe(true)
    const advanced = advanceFsrsState(badFsrs, 3, new Date(t0 + 86_400_000).toISOString(), Number.NaN)
    expect(Number.isFinite(advanced.fsrs.stabilityDays)).toBe(true)
    expect(Number.isFinite(advanced.fsrs.difficulty)).toBe(true)
    expect(Number.isFinite(Date.parse(advanced.fsrs.nextReviewAt))).toBe(true)

    const weakNanRecord: MemoryRecord = {
      id: 'nan-weak-card' as MemoryId,
      factId: 'nan-weak-fact' as MemoryId,
      category: 'user_fact',
      text: '弱项卡片稳定性异常',
      domain: 'study',
      kind: 'weak_concept',
      topic: 'NaN 测试',
      mastery: 'weak',
      scope: { kind: 'global' },
      status: 'active',
      createdAt: new Date(t0).toISOString(),
      lastUsedAt: new Date(t0).toISOString(),
      useCount: 0,
      approvedBy: 'test',
      fsrs: badFsrs,
      source: { kind: 'owner-ui', operationId: 'op-nan', detail: 'test', nature: 'reported' },
    }
    const nanOverview = buildStudyWorkbenchOverview([weakNanRecord], { nowMs: t0 })
    expect(nanOverview.allItems[0]?.retentionBand).toBe('consolidating')
    expect(nanOverview.buckets.strong).toBe(0)

    // B7: P3/G2 Chinese keyword regexes removed from inferMemoryMetadata
    expect(inferMemoryMetadata({ text: '概念混淆导致算法做错', domain: 'study' }).kind).toBe('weak_concept')
    expect(inferMemoryMetadata({ text: '刚搞懂动态规划豁然开朗', domain: 'study' }).kind).toBe('weak_concept')

    // F8: >20 due cards still match filter before slicing
    const { agent, store, host, lifetime, remote } = await createStudyFixture()
    const disposeTools = registerMemoryTools(
      agent, store, host, lifetime.signal, async () => ({ events: [], [Symbol.dispose]() {} }), { toolFilter: 'core' },
    )
    disposers.push(async () => { disposeTools() })

    for (let i = 0; i < 24; i += 1) {
      await remote.enqueueStudyEscapeHatch({ topic: `常规高频主题-${String(i)}` }, sig())
    }
    vi.setSystemTime(t0 + 2 * 3_600_000)
    await remote.enqueueStudyEscapeHatch({ topic: 'needle-稀有考点', detail: '排名第25位' }, sig())
    vi.setSystemTime(t0 + 5 * 86_400_000)

    const searchTool = agent.ctx.tools.get('avenlo_memory_search', agent)
    const filtered = await searchTool!.execute(
      { query: '', due_study_only: true, topic: 'needle', limit: 5 },
      makeToolExec(agent, 'avenlo_memory_search', { query: '', due_study_only: true, topic: 'needle', limit: 5 }),
    ) as { readonly records: readonly { readonly text: string }[] }
    expect(filtered.records).toHaveLength(1)
    expect(filtered.records[0]?.text).toContain('needle-稀有考点')

    // F9: 'map' must not collide with 'HashMap', and mastered cards are never clobbered on loose single-topic match
    const hashMapRes = await remote.recordExplainReaction(agent, { kind: 'confused', topic: 'HashMap' }, sig())
    const mapRes = await remote.recordExplainReaction(agent, { kind: 'confused', topic: 'map' }, sig())
    expect(mapRes.updatedRecordId).toBeDefined()
    expect(mapRes.updatedRecordId).not.toBe(hashMapRes.updatedRecordId)

    const masteredRec: MemoryRecord = {
      ...weakNanRecord,
      id: 'mastered-bin' as MemoryId,
      factId: 'mastered-bin-fact' as MemoryId,
      topic: '红黑树旋转',
      mastery: 'mastered',
    }
    expect(findMatchingStudyRecord({ records: [masteredRec], topic: '红黑树旋转' })).toBeUndefined()
    expect(findMatchingStudyRecord({ records: [masteredRec], topic: '红黑树旋转', conceptId: 'mastered-bin' })?.id).toBe('mastered-bin')

    // F10: whitespace-only title falls back to trimmed topic
    const wsTitleRes = await remote.recordExplainReaction(agent, {
      kind: 'aha',
      title: '   ',
      topic: '快速排序基准',
    }, sig())
    expect(wsTitleRes.updatedRecordId).toBeDefined()
    expect(store.get(wsTitleRes.updatedRecordId!)?.topic).toBe('快速排序基准')

    // applyStudyReviewInDocument sanitizes meta.errorTag & meta.sourceRef
    const doc = {
      format: 2 as const,
      drafts: [],
      records: [{ ...weakNanRecord, mastery: 'weak' as const }],
      approvals: [],
      evolutions: [],
      cautious: false,
    }
    expect(() => applyStudyReviewInDocument({
      document: doc,
      id: weakNanRecord.id,
      rating: 1,
      meta: { errorTag: 'sk-1234567890abcdef123456' },
    })).toThrow(/密钥|敏感/u)
    const reviewed = applyStudyReviewInDocument({
      document: doc,
      id: weakNanRecord.id,
      rating: 2,
      meta: {
        errorTag: `  ${'错'.repeat(60)}  `,
        sourceRef: { path: '\\??\\C:\\Windows\\win.ini' },
      },
    })
    expect(reviewed.record.errorTag?.length).toBe(48)
    expect(reviewed.record.sourceRef).toBeUndefined()
  })
})
