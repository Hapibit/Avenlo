import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { getOwnerMemoryUi } from './memory-test-helpers.ts'
import { isFeedbackMemoryText, isUserCorrectionOrDissatisfaction } from '../src/confirmation-policy.ts'
import { classifyUserCue } from '../src/cues.ts'
import { buildAutonomousRecoveryProposal, experienceCandidates } from '../src/experience.ts'
import { inspectMemoryHealth } from '../src/memory-health.ts'
import { closeRuntimeDb, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { MemoryStore } from '../src/store.ts'
import {
  rankAndFormatAsyncRecalledContextDetailed,
  renderCoreContextFromRecords,
  renderRelevantContextDetailedFromHits,
} from '../src/store-context.ts'
import {
  AUTO_RECALL_CIRCUIT_BREAK_SCORE,
  CORE_MEMORY_CIRCUIT_BREAK_SCORE,
  MemoryUsageTracker,
  UNADOPTED_UTILITY_FLOOR,
  UTILITY_MIN_SCORE,
} from '../src/store-usage.ts'
import type { MemoryId, MemoryPreference, MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function mid(raw: string): MemoryId {
  return brandString<MemoryId>(raw)
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = overrides.id ?? mid('rec-m3-1')
  const iso = '2026-12-01T10:00:00.000Z'
  return {
    id,
    factId: overrides.factId ?? id,
    category: 'user_fact',
    text: '用户喜欢在终端输出简洁结论',
    scope: { kind: 'global' },
    source: { sessionId: SessionId('sess-origin'), seqs: [1], detail: 'user', nature: 'reported' },
    status: 'active',
    createdAt: iso,
    lastUsedAt: iso,
    useCount: 0,
    approvedBy: 'direct',
    ...overrides,
  }
}

class QueuedTextAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly texts: string[] = []

  queueResponses(...responses: string[]): void {
    this.texts.push(...responses)
  }

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const text = this.texts.shift() ?? 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeRecoverySessionEvents(params: {
  readonly turn: number
  readonly userText: string
  readonly failedTool: string
  readonly recoveredTool: string
  readonly seqOffset?: number
}): SessionEvent[] {
  const base = params.seqOffset ?? 0
  const time = 1_766_000_000_000 + base * 1000
  const failCallId = ToolCallId(`call-fail-${base}`)
  const okCallId = ToolCallId(`call-ok-${base}`)
  return [
    { seq: SessionSeq(base + 0), time, type: 'turn/start', data: { turn: params.turn } },
    {
      seq: SessionSeq(base + 1),
      time,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({
        source: { kind: 'user', rpcId: `rpc-${base}` },
        content: [{ type: 'text', text: params.userText }],
      }),
    },
    {
      seq: SessionSeq(base + 2),
      time,
      type: 'tool/call',
      data: { turn: params.turn, step: 1, callId: failCallId, name: params.failedTool, arguments: '{"cmd":"cat foo"}' },
    },
    {
      seq: SessionSeq(base + 3),
      time,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: params.turn,
        step: 1,
        message: createToolResultMessage({
          callId: failCallId,
          content: [{ type: 'text', text: 'failed output' }],
          isError: true,
        }),
      },
    },
    {
      seq: SessionSeq(base + 4),
      time,
      type: 'tool/call',
      data: { turn: params.turn, step: 2, callId: okCallId, name: params.recoveredTool, arguments: '{"file_path":"foo"}' },
    },
    {
      seq: SessionSeq(base + 5),
      time,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: params.turn,
        step: 2,
        message: createToolResultMessage({
          callId: okCallId,
          content: [{ type: 'text', text: 'ok output' }],
          isError: false,
        }),
      },
    },
    { seq: SessionSeq(base + 6), time, type: 'turn/end', data: { turn: params.turn, reason: { kind: 'completed' } } },
  ]
}

function appendRecoveryTurnToAgent(
  agent: Agent,
  params: {
    readonly turn: number
    readonly userText: string
    readonly failedTool: string
    readonly recoveredTool: string
    readonly seqOffset: number
  },
): void {
  const failCallId = ToolCallId(`call-fail-${params.seqOffset}`)
  const okCallId = ToolCallId(`call-ok-${params.seqOffset}`)
  agent.session.append('turn/start', { turn: params.turn })
  agent.session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user', rpcId: `rpc-${params.seqOffset}` },
      content: [{ type: 'text', text: params.userText }],
    }),
    { surfaceOp: 'append' },
  )
  agent.session.append('tool/call', {
    turn: params.turn,
    step: 1,
    callId: failCallId,
    name: params.failedTool,
    arguments: '{"cmd":"cat foo"}',
  })
  agent.session.append(
    'tool/result',
    {
      turn: params.turn,
      step: 1,
      message: createToolResultMessage({
        callId: failCallId,
        content: [{ type: 'text', text: 'failed output' }],
        isError: true,
      }),
    },
    { surfaceOp: 'append' },
  )
  agent.session.append('tool/call', {
    turn: params.turn,
    step: 2,
    callId: okCallId,
    name: params.recoveredTool,
    arguments: '{"file_path":"foo"}',
  })
  agent.session.append(
    'tool/result',
    {
      turn: params.turn,
      step: 2,
      message: createToolResultMessage({
        callId: okCallId,
        content: [{ type: 'text', text: 'ok output' }],
        isError: false,
      }),
    },
    { surfaceOp: 'append' },
  )
  agent.session.append('turn/end', { turn: params.turn, reason: { kind: 'completed' } })
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('dynamic utility decay, soft circuit breakers, cues, autonomous recovery, and scope-safe health', () => {
  it('decays hit_unadopted from 0 down to -2.0 without lifting records below -2.0, and smoothly demotes utilityMultiplierOf down to 0.55', async () => {
    expect(UNADOPTED_UTILITY_FLOOR).toBe(-2.0)
    expect(UTILITY_MIN_SCORE).toBe(-5.0)
    expect(CORE_MEMORY_CIRCUIT_BREAK_SCORE).toBe(-2.0)
    expect(AUTO_RECALL_CIRCUIT_BREAK_SCORE).toBe(-3.0)
    expect(UNADOPTED_UTILITY_FLOOR).toBe(-2.0)
    expect(CORE_MEMORY_CIRCUIT_BREAK_SCORE).toBe(-2.0)
    expect(AUTO_RECALL_CIRCUIT_BREAK_SCORE).toBe(-3.0)

    const dir = await makeTempDir('avenlo-m3-decay-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(async () => { runtimeDb.close() })
    const tracker = new MemoryUsageTracker()

    const idNew = mid('card-new')
    const idDeep = mid('card-deep')
    const idNeutral = mid('card-neutral')
    const idPos = mid('card-pos')

    // 1. hit_unadopted decays from 0 down to bounded floor -2.0
    for (let i = 0; i < 25; i += 1) {
      tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_unadopted', recordIds: [idNew] })
    }
    expect(tracker.utilityScoreOf(idNew)).toBe(-2.0)

    // 2. Record already below -2.0 (-3.5 via 7x noise_dismissed) is NOT lifted back up by hit_unadopted
    for (let i = 0; i < 7; i += 1) {
      tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idDeep] })
    }
    expect(tracker.utilityScoreOf(idDeep)).toBe(-3.5)
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_unadopted', recordIds: [idDeep] })
    expect(tracker.utilityScoreOf(idDeep)).toBe(-3.5)
    runtimeDb.updateRetrievalUtility([idDeep], -0.1, UNADOPTED_UTILITY_FLOOR)
    expect(runtimeDb.loadRetrievalStats([idDeep]).get(idDeep)?.utilityScore).toBe(-3.5)

    // 3. Rehydrate verifies persistence in SQLite
    const reopened = new MemoryUsageTracker()
    reopened.hydrateFromRuntimeDb(runtimeDb)
    expect(reopened.utilityScoreOf(idNew)).toBe(-2.0)
    expect(reopened.utilityScoreOf(idDeep)).toBe(-3.5)

    // 4. Smooth utilityMultiplierOf curve
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'hit_helpful', recordIds: [idPos] })
    expect(tracker.utilityMultiplierOf(idNeutral)).toBe(1)
    expect(tracker.utilityMultiplierOf(idPos)).toBeGreaterThan(1)

    const idMild = mid('card-mild')
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idMild] }) // -0.5
    tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idMild] }) // -1.0
    expect(tracker.utilityScoreOf(idMild)).toBe(-1.0)
    expect(tracker.utilityMultiplierOf(idMild)).toBeGreaterThan(0.84)

    const idThresh = mid('card-thresh')
    for (let i = 0; i < 3; i += 1) {
      tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idThresh] })
    }
    expect(tracker.utilityScoreOf(idThresh)).toBe(-1.5)
    expect(tracker.utilityMultiplierOf(idThresh)).toBeCloseTo(0.8371, 3)

    const idMin = mid('card-min')
    for (let i = 0; i < 12; i += 1) {
      tracker.recordRetrievalFeedback(runtimeDb, { kind: 'noise_dismissed', recordIds: [idMin] })
    }
    expect(tracker.utilityScoreOf(idMin)).toBe(-5.0)
    expect(tracker.utilityMultiplierOf(idMin)).toBe(0.55)
    expect(tracker.utilityMultiplierOf(idThresh)).toBeGreaterThan(tracker.utilityMultiplierOf(idNew))
    expect(tracker.utilityMultiplierOf(idNew)).toBeGreaterThan(tracker.utilityMultiplierOf(idDeep))
    expect(tracker.utilityMultiplierOf(idDeep)).toBeGreaterThan(tracker.utilityMultiplierOf(idMin))
  })

  it('applies soft circuit breakers on <core_memory> (<= -2.0) and <recalled_memory> (< -3.0) while protecting pinned and explicit search', async () => {
    const dir = await makeTempDir('avenlo-m3-breaker-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('sess-breaker-origin')
    const readerSid = SessionId('sess-breaker-reader')
    const sig = new AbortController().signal

    const recCoreBreak = (await store.remember({
      category: 'user_fact',
      text: '配置基准校验需要检查缓存失效策略',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'user', nature: 'reported' },
    }, { sessionId: sid })).record!

    const recRecallBoundary = (await store.remember({
      category: 'user_fact',
      text: '配置基准校验边界保留规则在三点零分仍然可见',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'user', nature: 'reported' },
    }, { sessionId: sid })).record!

    const recRecallBreak = (await store.remember({
      category: 'user_fact',
      text: '配置基准校验过时噪点在低于负三点零时被动熔断',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [3], detail: 'user', nature: 'reported' },
    }, { sessionId: sid })).record!

    const recPinned = (await store.remember({
      category: 'user_fact',
      text: '配置基准校验置顶硬约束永远受保护不被熔断',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [4], detail: 'user', nature: 'reported' },
    }, { sessionId: sid })).record!
    await store.setOwnerPreference(recPinned.id, { pinned: true }, null, sig, { sessionId: sid })

    // recCoreBreak -> -2.0 (4x -0.5): excluded from <core_memory>, still in <recalled_memory>
    for (let i = 0; i < 4; i += 1) {
      store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [recCoreBreak.id] })
    }
    // recRecallBoundary -> -3.0 (6x -0.5): excluded from <core_memory>, STILL in <recalled_memory>
    for (let i = 0; i < 6; i += 1) {
      store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [recRecallBoundary.id] })
    }
    // recRecallBreak -> -3.5 (7x -0.5): excluded from both <core_memory> and passive <recalled_memory>
    // recPinned -> -5.0 (10x -0.5): pinned protects both <core_memory> and <recalled_memory>
    for (let i = 0; i < 7; i += 1) {
      store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [recRecallBreak.id] })
    }
    for (let i = 0; i < 10; i += 1) {
      store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [recPinned.id] })
    }

    const coreXml = store.renderCoreContext(readerSid, new Set(), { sessionId: readerSid })
    expect(coreXml).toContain('置顶硬约束')
    expect(coreXml).not.toContain('缓存失效策略')
    expect(coreXml).not.toContain('三点零分')
    expect(coreXml).not.toContain('被动熔断')

    // Turn-1 KV-cache freeze: renderStableWithFrozenCore preserves frozenCoreText even after new decay
    const recKeep = (await store.remember({
      category: 'user_fact',
      text: '配置基准校验正常核心条目在冻结期后仍保持前文一致',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [5], detail: 'user', nature: 'reported' },
    }, { sessionId: sid })).record!
    const snapBefore = store.renderStableContextSnapshot(readerSid, new Set(), { sessionId: readerSid })
    expect(snapBefore.coreText).toContain('正常核心条目')
    for (let i = 0; i < 5; i += 1) {
      store.recordRetrievalFeedback({ kind: 'noise_dismissed', recordIds: [recKeep.id] })
    }
    const frozenText = store.renderStableWithFrozenCore(
      readerSid,
      new Set(),
      { sessionId: readerSid },
      snapBefore.coreText,
    )
    expect(frozenText).toContain(snapBefore.coreText)

    // Passive <recalled_memory> allows -2.0 and -3.0, excludes < -3.0 (-3.5)
    const recalledXml = store.renderRelevantContext(
      readerSid,
      new Set(),
      '配置基准校验',
      { sessionId: readerSid },
      new Set(),
      2048,
      5,
    )
    expect(recalledXml).toContain('缓存失效策略')
    expect(recalledXml).toContain('三点零分')
    expect(recalledXml).not.toContain('被动熔断')

    const nowAfterSeed = Date.now() + 60_000
    // Async recall pure helper also enforces strict < -3.0 and preserves pinned
    const asyncRecalled = rankAndFormatAsyncRecalledContextDetailed({
      records: [recRecallBoundary, recRecallBreak, recPinned],
      preferences: [{ factId: recPinned.factId, pinned: true, importance: 0, updatedAt: '2026-12-01T10:00:00.000Z' }],
      sessionId: readerSid,
      visible: new Set(),
      coreIds: new Set(),
      utilityMultiplierOf: () => 1,
      utilityScoreOf: id => store.utilityScoreOf(id),
      maxHits: 5,
      budget: 2048,
      now: nowAfterSeed,
    })
    expect(asyncRecalled.ids).toContain(recRecallBoundary.id)
    expect(asyncRecalled.ids).toContain(recPinned.id)
    expect(asyncRecalled.ids).not.toContain(recRecallBreak.id)

    // Pure renderCoreContextFromRecords / renderRelevantContextDetailedFromHits checks
    const pureCore = renderCoreContextFromRecords({
      approvedRecords: [recCoreBreak, recPinned],
      preferences: [{ factId: recPinned.factId, pinned: true, importance: 0, updatedAt: '2026-12-01T10:00:00.000Z' }],
      maxBytesCap: 4096,
      sessionId: readerSid,
      visible: new Set(),
      utilityScoreOf: id => store.utilityScoreOf(id),
    })
    expect(pureCore.ids.has(recPinned.id)).toBe(true)
    expect(pureCore.ids.has(recCoreBreak.id)).toBe(false)

    const pureHits = renderRelevantContextDetailedFromHits({
      sessionId: readerSid,
      visible: new Set(),
      effective: [recRecallBoundary, recRecallBreak],
      preferences: new Map<string, MemoryPreference>(),
      scoredHits: [
        { id: recRecallBreak.id, score: 9.0, lexicalScore: 9.0 },
        { id: recRecallBoundary.id, score: 5.0, lexicalScore: 5.0 },
      ],
      expandWithPpr: () => new Map(),
      effectiveEbbinghausScore: () => 1,
      utilityMultiplierOf: () => 1,
      utilityScoreOf: id => store.utilityScoreOf(id),
      lexicalNoiseRatio: 0.3,
      pprMinScore: 0.03,
      excludeIds: new Set(),
      budget: 2048,
      limit: 5,
      now: nowAfterSeed,
    })
    expect(pureHits.ids).toEqual([recRecallBoundary.id])

    // Explicit active search & recallDetailed ALWAYS find circuit-broken records
    const activeSearch = store.search('被动熔断', undefined, 5, { sessionId: readerSid })
    expect(activeSearch.some(r => r.id === recRecallBreak.id)).toBe(true)
    const activeRecall = await store.recallDetailed('被动熔断', { sessionId: readerSid })
    expect(activeRecall.records.some(r => r.id === recRecallBreak.id)).toBe(true)
  })

  it('detects spoken dissatisfaction cues into CueBuffer (salience 0.90) without false positives on code/neutral bug reports', () => {
    for (const phrase of [
      '太AI了，直接给结论',
      '太啰嗦了',
      '废话太多，没抓住重点',
      '别这么写，应该用 early return',
      '不要这么写',
      '答非所问，下次别这样',
      '记住这个教训',
      '不对，应该先验证类型',
      '不是这样的',
      'stop doing that',
      'too verbose, missed the point',
    ]) {
      expect(isUserCorrectionOrDissatisfaction(phrase)).toBe(true)
    }

    expect(isFeedbackMemoryText('太AI了，以后回答直接给结论')).toBe(true)
    expect(isFeedbackMemoryText('别总是输出一大堆套话')).toBe(true)

    // Neutral bug descriptions and code blocks must NOT false-trigger
    expect(isUserCorrectionOrDissatisfaction('这个测试报告 wrong parameter type 错误')).toBe(false)
    expect(isUserCorrectionOrDissatisfaction('日志里打印了 ```\ntoo verbose\n``` 请帮忙排查')).toBe(false)
    expect(isUserCorrectionOrDissatisfaction('帮我重构 packages/avenlo/memory 的索引')).toBe(false)

    // classifyUserCue returns preference salience 0.90 (including 3-char "太啰嗦")
    expect(classifyUserCue('太啰嗦')).toEqual({
      kind: 'preference',
      salience: 0.90,
      snippet: '太啰嗦',
    })
    expect(classifyUserCue('太AI了，别这么写')).toEqual({
      kind: 'preference',
      salience: 0.90,
      snippet: '太AI了，别这么写',
    })
    // Denied write & secrets still veto
    expect(classifyUserCue('别记太啰嗦')).toBeUndefined()
    expect(classifyUserCue('太AI了，我的 api_key=sk-1234567890abcdef1234567890')).toBeUndefined()
  })

  it('tracks lastTurnRecalledIdsBySession for owner-only correction_after_recall at most once per batch and clears on normal turns', async () => {
    const home = await makeTempDir('avenlo-m3-recall-fb-')
    cleanups.push(async () => {
      closeRuntimeDb(join(home, 'avenlo'))
    })
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new QueuedTextAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)

    const readerAgent = await loop.create(SessionId('m3-reader'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    // Seed two overflow memories FIRST, then 5 newer core user_facts so the first two go into <recalled_memory>
    const viteMem = await ui.remember(
      readerAgent,
      '部署前端统一采用 vite 构建流水线校验产物',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in viteMem || viteMem.record === undefined) throw new Error('expected vite memory')
    const sqliteMem = await ui.remember(
      readerAgent,
      '后端测试数据库默认使用 sqlite 内存快照做隔离',
      'user_fact',
      'global',
      undefined,
      sig,
    )
    if ('cancelled' in sqliteMem || sqliteMem.record === undefined) throw new Error('expected sqlite memory')
    await new Promise(resolve => setTimeout(resolve, 15))
    for (let i = 1; i <= 5; i += 1) {
      await ui.remember(readerAgent, `核心日常工作原则第${String(i)}条：保持模块结构清晰`, 'user_fact', 'global', undefined, sig)
    }

    const readHarnessState = () => {
      const db = new MemoryRuntimeDb(join(home, 'avenlo'))
      const raw = db.getMetaValue('memo_harness_state')
      return raw === undefined ? undefined : JSON.parse(raw) as { stats: { helpful: number; unadopted?: number; corrections: number } }
    }
    const readHarnessCorrections = (): number => readHarnessState()?.stats.corrections ?? 0

    adapter.queueResponses(
      // Turn 1: substantive non-adopting reply -> recalls vite memory, sets lastTurnRecalledIdsBySession
      '请提供具体的目录结构与环境变量说明以便我继续分析。',
      // Turn 2: dissatisfaction -> triggers correction_after_recall once
      '抱歉，我精简回答直接给结论。',
      // Turn 3: dissatisfaction without new recall -> must NOT double-penalize
      '收到，我会注意表达方式。',
      // Turn 4: recalls sqlite memory
      '请说明你希望测试的具体模块范围。',
      // Turn 5: normal non-dissatisfaction owner turn -> clears stale recalled batch
      '已确认下一步计划。',
      // Turn 6: late dissatisfaction -> must NOT penalize Turn 4's cleared batch
      '好的，我调整输出。',
    )

    const sendTurn = async (text: string, rpcId: string): Promise<void> => {
      readerAgent.followup(createUserMessage({
        source: { kind: 'user', rpcId },
        content: [{ type: 'text', text }],
      }))
      await readerAgent.whenIdle()
    }

    // Turn 1: triggers <recalled_memory> for vite
    await sendTurn('部署前端怎么构建产物', 'rpc-t1')
    expect(JSON.stringify(adapter.requests.at(-1)?.messages ?? [])).toContain('<recalled_memory>')
    expect(readHarnessCorrections()).toBe(0)

    // Non-owner message must NOT consume lastTurnRecalledIdsBySession or emit correction_after_recall
    readerAgent.session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '太啰嗦了，没抓住重点' }],
      }),
      { surfaceOp: 'append' },
    )
    expect(readHarnessCorrections()).toBe(0)

    // Turn 2: owner dissatisfaction consumes batch once -> corrections = 1
    await sendTurn('太啰嗦了，没抓住重点', 'rpc-t2')
    expect(readHarnessState()).toMatchObject({ stats: { corrections: 1 } })

    // Turn 3: repeated dissatisfaction without new <recalled_memory> -> corrections stays 1
    await sendTurn('不要这么写', 'rpc-t3')
    expect(readHarnessCorrections()).toBe(1)

    // Turn 4: triggers <recalled_memory> for sqlite
    await sendTurn('后端测试数据库怎么隔离', 'rpc-t4')
    expect(JSON.stringify(adapter.requests.at(-1)?.messages ?? [])).toContain('<recalled_memory>')

    // Turn 5: normal non-dissatisfaction owner turn clears stale recalled batch
    await sendTurn('明白了，请继续下一步', 'rpc-t5')
    expect(readHarnessCorrections()).toBe(1)

    // Turn 6: subsequent dissatisfaction does NOT resurrect Turn 4's cleared batch
    await sendTurn('答非所问', 'rpc-t6')
    expect(readHarnessCorrections()).toBe(1)
  })

  it('plans & atomically stages deduplicated autonomous recovery pitfall drafts with secret/denied-write gates and per-session <= 2 cap', async () => {
    const events1 = makeRecoverySessionEvents({
      turn: 1,
      userText: '帮我读取文件并排查配置',
      failedTool: 'pwsh',
      recoveredTool: 'read',
      seqOffset: 0,
    })
    const candidates1 = experienceCandidates(events1, 0, 20)
    expect(candidates1).toHaveLength(1)
    expect(candidates1[0]!.recoveredFromTools).toEqual(['pwsh'])

    const dir = await makeTempDir('avenlo-m3-recovery-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const sid = SessionId('sess-rec-stage')
    const view = { sessionId: sid, workspaceId: WorkspaceId('ws-rec-stage') }

    // 1. Denied write in userTexts rejects cleanly without staging
    await expect(store.stageAutonomousRecoveryDraft(
      { candidate: candidates1[0]!, userTexts: ['别记这次排查过程'] },
      view,
    )).rejects.toThrow(/取消|不要记/u)
    expect(store.drafts()).toHaveLength(0)

    // 2. Secret in userTexts rejects cleanly without staging
    await expect(store.stageAutonomousRecoveryDraft(
      { candidate: candidates1[0]!, userTexts: ['api_key=sk-1234567890abcdef1234567890'] },
      view,
    )).rejects.toThrow(/密钥/u)
    expect(store.drafts()).toHaveLength(0)

    // 3. Valid recovery candidate stages 1 reviewable T2_CONSOLIDATED pitfall draft with proceduralSkill
    const staged = await store.stageAutonomousRecoveryDraft(
      { candidate: candidates1[0]!, userTexts: ['帮我读取文件'] },
      view,
    )
    expect(staged).toBeDefined()
    expect(staged?.kind).toBe('pitfall')
    expect(staged?.category).toBe('shared_experience')
    expect(staged?.domain).toBe('project')
    expect(staged?.trustTier).toBe('T2_CONSOLIDATED')
    expect(staged?.draftReason).toBe('tool-derived')
    expect(staged?.proceduralSkill?.outcome).toBe('failure_recovery')
    expect(store.listApproved(view)).toHaveLength(0)

    // Verify avenlo-core.sqlite persists the single draft cleanly
    expect(readCoreMemoryDoc(dir).memories.drafts).toHaveLength(1)

    // 4a. Idempotent deduplication: exact same-turn replay produces undefined and keeps 1 pending draft
    const stagedSameTurn = await store.stageAutonomousRecoveryDraft(
      { candidate: candidates1[0]!, userTexts: ['帮我读取文件'] },
      view,
    )
    expect(stagedSameTurn).toBeUndefined()
    expect(store.drafts()).toHaveLength(1)
    expect(store.listApproved(view)).toHaveLength(0)

    // 4b. Second verified recovery in a distinct turn auto-promotes the pending tool-derived pitfall draft to active
    const eventsDup = makeRecoverySessionEvents({
      turn: 2,
      userText: '再读一次文件',
      failedTool: 'pwsh',
      recoveredTool: 'read',
      seqOffset: 20,
    })
    const candidatesDup = experienceCandidates(eventsDup, 0, 20)
    const stagedDup = await store.stageAutonomousRecoveryDraft(
      { candidate: candidatesDup[0]!, userTexts: ['再读一次文件'] },
      view,
    )
    expect(stagedDup).toBeUndefined()
    expect(store.drafts()).toHaveLength(0)
    const promotedRecords = store.listApproved(view)
    expect(promotedRecords).toHaveLength(1)
    expect(promotedRecords[0]?.trustTier).toBe('T2_CONSOLIDATED')
    expect(promotedRecords[0]?.kind).toBe('pitfall')
    expect(promotedRecords[0]?.proceduralSkill?.outcome).toBe('failure_recovery')

    // 4c. Third identical recovery is deduplicated against the active promoted record (no duplicate draft or record)
    const eventsThird = makeRecoverySessionEvents({
      turn: 3,
      userText: '第三次读文件',
      failedTool: 'pwsh',
      recoveredTool: 'read',
      seqOffset: 40,
    })
    const candidatesThird = experienceCandidates(eventsThird, 0, 20)
    const stagedThird = await store.stageAutonomousRecoveryDraft(
      { candidate: candidatesThird[0]!, userTexts: ['第三次读文件'] },
      view,
    )
    expect(stagedThird).toBeUndefined()
    expect(store.drafts()).toHaveLength(0)
    expect(store.listApproved(view)).toHaveLength(1)

    // 5. Fallback seqs when sharedSeq is undefined + 240 ceiling guard
    const { sharedSeq: _omittedSharedSeq, ...noSharedCandidate } = candidates1[0]!
    void _omittedSharedSeq
    const fakeDrafts = Array.from({ length: 240 }, (_, idx) => ({
      ...staged!,
      id: mid(`d-${idx}`),
    }))
    expect(buildAutonomousRecoveryProposal({
      candidate: noSharedCandidate,
      view,
      existingDrafts: fakeDrafts,
      existingActiveRecords: [],
    })).toBeUndefined()

    const plannedFallback = buildAutonomousRecoveryProposal({
      candidate: { ...noSharedCandidate, toolName: 'edit', recoveredFromTools: ['bash'], stepSequence: ['bash', 'edit'] },
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(plannedFallback?.proposal.source.kind).not.toBe('owner-ui')
    if (plannedFallback?.proposal.source.kind === undefined || plannedFallback?.proposal.source.kind === 'session') {
      expect(plannedFallback?.proposal.source.seqs).toEqual([noSharedCandidate.seqs[0], noSharedCandidate.seqs[1]])
    }
  })

  it('auto-stages up to 2 recovery drafts per session on completed root turn/end and blocks denied/tainted turns', async () => {
    const home = await makeTempDir('avenlo-m3-turnend-')
    cleanups.push(async () => {
      closeRuntimeDb(join(home, 'avenlo'))
    })
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const adapter = new QueuedTextAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)

    const rootAgent = await loop.create(SessionId('m3-auto-stage-root'), { provider: 'mock', model: 'mock' })

    // Turn 1: denied write -> blocked
    appendRecoveryTurnToAgent(rootAgent, {
      turn: 1, userText: '别记这次错误恢复', failedTool: 'tool_a1', recoveredTool: 'tool_b1', seqOffset: 0,
    })
    // Turn 2: valid recovery #1 -> staged
    appendRecoveryTurnToAgent(rootAgent, {
      turn: 2, userText: '帮我处理构建', failedTool: 'tool_a2', recoveredTool: 'tool_b2', seqOffset: 7,
    })
    // Turn 3: valid recovery #2 -> staged
    appendRecoveryTurnToAgent(rootAgent, {
      turn: 3, userText: '继续处理测试', failedTool: 'tool_a3', recoveredTool: 'tool_b3', seqOffset: 14,
    })
    // Turn 4: valid recovery #3 -> capped at <= 2 per session!
    appendRecoveryTurnToAgent(rootAgent, {
      turn: 4, userText: '继续处理部署', failedTool: 'tool_a4', recoveredTool: 'tool_b4', seqOffset: 21,
    })

    const avenloDir = join(home, 'avenlo')
    await vi.waitFor(() => {
      const doc = readCoreMemoryDoc(avenloDir).memories
      expect(doc.drafts.length).toBeGreaterThanOrEqual(2)
    }, { timeout: 3000 })
    await new Promise(resolve => setTimeout(resolve, 100))

    const raw = readCoreMemoryDoc(avenloDir).memories
    expect(raw.records).toHaveLength(0)
    expect(raw.drafts).toHaveLength(2)
    expect(raw.drafts.every(d => d.kind === 'pitfall' && d.draftReason === 'tool-derived' && d.trustTier === 'T2_CONSOLIDATED')).toBe(true)
    expect(raw.drafts.some(d => d.text.includes('tool_a1'))).toBe(false)

    // Tainted session (e.g., web_fetch tool call) blocks recovery staging completely
    const taintedAgent = await loop.create(SessionId('m3-auto-stage-tainted'), { provider: 'mock', model: 'mock' })
    appendRecoveryTurnToAgent(taintedAgent, {
      turn: 1, userText: '抓取网页后修复错误', failedTool: 'web_fetch', recoveredTool: 'tool_clean', seqOffset: 100,
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const rawAfterTainted = readCoreMemoryDoc(avenloDir).memories
    expect(rawAfterTainted.drafts.some(d => d.text.includes('web_fetch'))).toBe(false)
  })

  it('never flags cross-scope memories as contradictions while preserving same-scope slot and polarity conflicts', () => {
    const wsA = WorkspaceId('ws-m3-a')
    const wsB = WorkspaceId('ws-m3-b')
    const globalCpp = makeRecord({
      id: mid('g-cpp'),
      text: '全局偏好始终使用 C++ 进行底层开发',
      domain: 'project',
      scope: { kind: 'global' },
      createdAt: '2026-11-01T00:00:00.000Z',
    })
    const wsRust = makeRecord({
      id: mid('w-rust'),
      text: '本项目禁止使用 C++，统一使用 Rust',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: wsA },
      createdAt: '2026-11-05T00:00:00.000Z',
    })
    const wsBun = makeRecord({
      id: mid('w-bun'),
      text: '本项目统一使用 bun 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: wsB },
      createdAt: '2026-11-06T00:00:00.000Z',
    })
    const crossReport = inspectMemoryHealth({
      records: [globalCpp, wsRust, wsBun],
      preferences: [],
      nowMs: Date.parse('2026-12-01T00:00:00.000Z'),
    })
    expect(crossReport.contradictions).toHaveLength(0)

    const sameWsPnpm = makeRecord({
      id: mid('w-pnpm'),
      text: '本项目统一使用 pnpm 作为包管理器',
      domain: 'project',
      scope: { kind: 'workspace', workspaceId: wsB },
      createdAt: '2026-11-07T00:00:00.000Z',
    })
    const sameReport = inspectMemoryHealth({
      records: [wsBun, sameWsPnpm],
      preferences: [],
      nowMs: Date.parse('2026-12-01T00:00:00.000Z'),
    })
    expect(sameReport.contradictions).toHaveLength(1)
    expect(sameReport.contradictions[0]!.reason).toBe('slot-conflict')
  })
})
