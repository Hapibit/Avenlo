/**
 * Soundness, parity, and hot-path tests for AgentFold (`agent-fold.ts`) optimizations:
 * - Pre-computed `spans` option parity for `selectProactiveFoldRange` and `selectMarathonPrefixFoldRange`
 * - Single-pass `detectSubtaskSpans` event lookup bound and transient-prefix handling
 * - CJK-interleaved multi-subtask tool-call/result pairing integrity and leading `system/message` protection
 * - Marathon prefix folding `minBatches`, `retainRecentSteps`, and `retainTokens` enforcement
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createDetachedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionId,
} from '@deepseek-ai/dsh-compaction'
import {
  detectSubtaskSpans,
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
  type ProactiveFoldSelection,
  type SelectMarathonFoldOptions,
  type SelectProactiveFoldOptions,
} from '@deepseek-ai/dsh-compaction-basic/src/agent-fold.ts'
import {
  captureSurfaceMeasurement,
  measureAtCurrentRevision,
} from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ContextFormed,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
    'avenlo-memory': { kind: 'avenlo-memory' } & ContextFormed
  }
}

const MODEL = 'mock-model'

interface TestHarness {
  readonly ctx: Context
  readonly session: Session
}

const activeContexts: Context[] = []

afterEach(async () => {
  await Promise.all(activeContexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function createTestSession(id: string): Promise<TestHarness> {
  const ctx = new Context()
  activeContexts.push(ctx)
  new MemorySessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  new TokenMeter(ctx)
  const session = await createDetachedSession(ctx, { id: brandString<SessionId>(id) })
  session.append('request/header', {
    reason: 'initial',
    header: { config: { provider: MODEL, model: MODEL } },
  })
  return { ctx, session }
}

function appendSystemHead(session: Session, text: string): SessionSeq {
  const event = session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(text),
  }, { surfaceOp: 'append' })
  return event.seq
}

function appendUserText(session: Session, text: string): SessionSeq {
  const event = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return event.seq
}

function appendCheckpoint(session: Session, compactionId: string, text: string): SessionSeq {
  const event = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: compactCheckpointSource(brandString<CompactionId>(compactionId)),
  }), { surfaceOp: 'append' })
  return event.seq
}

function appendRuntimeContext(session: Session, text: string): SessionSeq {
  const event = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'runtime-context' },
  }), { surfaceOp: 'append' })
  return event.seq
}

function appendAssistantText(session: Session, turn: number, step: number, text: string): SessionSeq {
  session.append('step/start', { turn, step })
  const event = session.append('assistant/message', {
    turn,
    step,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
  return event.seq
}

interface ToolBatchSpec {
  readonly turn: number
  readonly step: number
  readonly callIds: readonly string[]
  readonly resultText: string
}

interface AppendedToolBatch {
  readonly assistantSeq: SessionSeq
  readonly lastResultSeq: SessionSeq
  readonly toolCallCount: number
}

function appendToolBatch(session: Session, spec: ToolBatchSpec): AppendedToolBatch {
  session.append('step/start', { turn: spec.turn, step: spec.step })
  const assistantEvent = session.append('assistant/message', {
    turn: spec.turn,
    step: spec.step,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: spec.callIds.map(id => ({
        type: 'tool-call' as const,
        id: brandString<ToolCallId>(id),
        name: 'read_file',
        arguments: JSON.stringify({ path: `src/${id}.ts` }),
      })),
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })

  let lastResultSeq = assistantEvent.seq
  for (const id of spec.callIds) {
    const resultEvent = session.append('tool/result', {
      turn: spec.turn,
      step: spec.step,
      message: createToolResultMessage({
        callId: brandString<ToolCallId>(id),
        content: [{ type: 'text', text: `${spec.resultText} [${id}]` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    lastResultSeq = resultEvent.seq
  }
  session.append('step/end', { turn: spec.turn, step: spec.step })

  return {
    assistantSeq: assistantEvent.seq,
    lastResultSeq,
    toolCallCount: spec.callIds.length,
  }
}

/** Assert zero orphan tool calls or tool results inside the folded range and across the remainder. */
function assertZeroOrphanToolPairs(
  session: Session,
  selection: ProactiveFoldSelection,
  systemSeq: SessionSeq,
): void {
  const surfaceNodes = session.surface.nodes
  const startIdx = surfaceNodes.indexOf(selection.start)
  const endIdx = surfaceNodes.indexOf(selection.end)
  expect(startIdx).toBeGreaterThanOrEqual(0)
  expect(endIdx).toBeGreaterThanOrEqual(startIdx)

  // Leading system/message MUST never be inside the folded range.
  expect(selection.start).not.toBe(systemSeq)
  expect(surfaceNodes.slice(startIdx, endIdx + 1)).not.toContain(systemSeq)

  // Both fold edges must be tool-pairing balanced.
  expect(toolPairingBalancedBefore(session, selection.start)).toBe(true)
  expect(toolPairingBalancedAfter(session, selection.end)).toBe(true)

  const checkPartition = (seqs: readonly SessionSeq[]): void => {
    const calls = new Set<string>()
    const results = new Set<string>()
    for (const seq of seqs) {
      const event = session.eventAt(seq)
      expect(event).toBeDefined()
      if (event === undefined) continue
      if (event.type === 'assistant/message') {
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') calls.add(block.id)
        }
      } else if (event.type === 'tool/result') {
        results.add(event.data.message.toolCallId)
      }
    }
    expect(calls.size).toBe(results.size)
    for (const id of calls) {
      expect(results.has(id)).toBe(true)
    }
  }

  checkPartition(surfaceNodes.slice(startIdx, endIdx + 1))
  checkPartition([...surfaceNodes.slice(0, startIdx), ...surfaceNodes.slice(endIdx + 1)])
}

describe('AgentFold pre-computed spans parity & single-scan hot path', () => {
  it('matches default internal detectSubtaskSpans across proactive modes and avoids redundant eventAt calls', async () => {
    const { ctx, session } = await createTestSession('agent-fold-parity-proactive')
    appendSystemHead(session, 'System prompt constitution')
    appendRuntimeContext(session, '<runtime_context>cwd=/workspace/avenlo</runtime_context>')

    // Span 0: prior checkpoint
    appendCheckpoint(session, 'cp-prior', '<compacted-summary>Prior milestone completed.</compacted-summary>')
    appendAssistantText(session, 1, 1, 'Acknowledged prior checkpoint context. ' + 'summary '.repeat(80))

    // Span 1: completed tool-heavy subtask
    appendUserText(session, 'Subtask 1: inspect compaction pipeline ' + 'detail '.repeat(60))
    appendToolBatch(session, {
      turn: 2,
      step: 1,
      callIds: ['p1-c1', 'p1-c2'],
      resultText: 'Inspection payload '.repeat(60),
    })
    appendAssistantText(session, 2, 2, 'Finished subtask 1 review.')

    // Span 2: completed second subtask
    appendUserText(session, 'Subtask 2: verify token pricing ' + 'metrics '.repeat(60))
    appendToolBatch(session, {
      turn: 3,
      step: 1,
      callIds: ['p2-c1', 'p2-c2'],
      resultText: 'Pricing output '.repeat(60),
    })
    appendAssistantText(session, 3, 2, 'Finished subtask 2 verification.')

    // Span 3: recent active subtask (retained verbatim)
    appendUserText(session, 'Subtask 3: finalize patch')

    const measurement = ctx.tokenMeter.measure(session)
    const eventAtSpy = vi.spyOn(session, 'eventAt')

    // Prime tool-pairing cache first, then measure pure detectSubtaskSpans eventAt count.
    detectSubtaskSpans(session, measurement)
    eventAtSpy.mockClear()

    const precomputed = detectSubtaskSpans(session, measurement)
    expect(precomputed).toHaveLength(4)
    // Single linear scan: at most 1 eventAt call per surface node.
    expect(eventAtSpy.mock.calls.length).toBeLessThanOrEqual(session.surface.nodes.length)

    const optionVariants: readonly SelectProactiveFoldOptions[] = [
      { retainTokens: 0, minSpanTokens: 80, minToolCalls: 2, retainRecentSubtasks: 1 },
      { retainTokens: 0, minSpanTokens: 80, minToolCalls: 2, retainRecentSubtasks: 1, preferredMode: 'granular' },
      { retainTokens: 0, minSpanTokens: 80, minToolCalls: 2, retainRecentSubtasks: 1, preferredMode: 'deep' },
      { retainTokens: 200, minSpanTokens: 80, minToolCalls: 2, retainRecentSubtasks: 1 },
      { retainTokens: 0, minSpanTokens: 80, minToolCalls: 2, retainRecentSubtasks: 2, preferredMode: 'granular' },
    ]

    for (const opts of optionVariants) {
      const baseline = selectProactiveFoldRange(session, measurement, opts)
      eventAtSpy.mockClear()
      const withSpans = selectProactiveFoldRange(session, measurement, { ...opts, spans: precomputed })
      expect(withSpans).toEqual(baseline)
      // Pre-computed spans skips detectSubtaskSpans and performs 0 eventAt calls.
      expect(eventAtSpy).not.toHaveBeenCalled()
    }

    // Marathon fast-exit on non-marathon tail span also skips eventAt when spans are provided.
    const marathonOpts: SelectMarathonFoldOptions = {
      retainTokens: 0,
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 3,
    }
    const marathonBaseline = selectMarathonPrefixFoldRange(session, measurement, marathonOpts)
    expect(marathonBaseline).toBeNull()
    eventAtSpy.mockClear()
    const marathonWithSpans = selectMarathonPrefixFoldRange(session, measurement, {
      ...marathonOpts,
      spans: precomputed,
    })
    expect(marathonWithSpans).toEqual(marathonBaseline)
    expect(eventAtSpy).not.toHaveBeenCalled()
  })

  it('preserves transient-prefix omission and non-transient leading-span inclusion in single-pass detection', async () => {
    // Purely transient surface -> 0 spans
    const transientOnly = await createTestSession('agent-fold-transient-only')
    appendSystemHead(transientOnly.session, 'System')
    appendRuntimeContext(transientOnly.session, '<runtime_context>only transient</runtime_context>')
    expect(detectSubtaskSpans(transientOnly.session, transientOnly.ctx.tokenMeter.measure(transientOnly.session))).toEqual([])

    // Leading transient + assistant message before first user turn -> leading span [1..2] kept
    const mixedLeading = await createTestSession('agent-fold-mixed-leading')
    appendSystemHead(mixedLeading.session, 'System')
    const rtSeq = appendRuntimeContext(mixedLeading.session, '<runtime_context>snapshot</runtime_context>')
    const assistSeq = appendAssistantText(mixedLeading.session, 1, 1, 'Proactive greeting before user input')
    const userSeq = appendUserText(mixedLeading.session, 'First explicit user subtask')

    const spans = detectSubtaskSpans(mixedLeading.session, mixedLeading.ctx.tokenMeter.measure(mixedLeading.session))
    expect(spans).toHaveLength(2)
    expect(spans[0]?.start).toBe(rtSeq)
    expect(spans[0]?.end).toBe(assistSeq)
    expect(spans[0]?.completed).toBe(true)
    expect(spans[1]?.start).toBe(userSeq)
    expect(spans[1]?.end).toBe(userSeq)
    expect(spans[1]?.completed).toBe(false)
  })
})

describe('AgentFold CJK-interleaved multi-subtask pairing & system head protection', () => {
  it('never folds leading system/message and produces 0 orphan tool-call/result pairs across CJK subtasks', async () => {
    const { ctx, session } = await createTestSession('agent-fold-cjk-subtasks')
    const systemSeq = appendSystemHead(session, '系统宪法：禁止折叠 leading system/message，保持严格工具配对。')
    appendRuntimeContext(session, '<runtime_context>目录=/workspace/中文路径; 时区=Asia/Shanghai</runtime_context>')

    // Subtask 1 (CJK + parallel tool batch + follow-up batch)
    const sub1Start = appendUserText(session, '任务一：请分析编译配置与缓存命中率，' + '上下文细节说明。'.repeat(55))
    appendToolBatch(session, {
      turn: 1,
      step: 1,
      callIds: ['cjk-t1-a', 'cjk-t1-b'],
      resultText: '读取配置结果：包含中文注释与路径 src/核心/模块.ts '.repeat(35),
    })
    appendToolBatch(session, {
      turn: 1,
      step: 2,
      callIds: ['cjk-t1-c'],
      resultText: '日志摘要：零错误通过校验 '.repeat(30),
    })
    const sub1End = appendAssistantText(session, 1, 3, '任务一已完成，所有配置项均已核对无误。')

    // Subtask 2 (CJK + tool batch)
    const sub2Start = appendUserText(session, '任务二：核查并发锁与重试队列边界，' + '详细追踪记录。'.repeat(55))
    appendToolBatch(session, {
      turn: 2,
      step: 1,
      callIds: ['cjk-t2-a', 'cjk-t2-b'],
      resultText: '队列状态：所有任务均成对完成 '.repeat(35),
    })
    const sub2End = appendAssistantText(session, 2, 2, '任务二核查完毕，边界条件满足约束。')

    // Subtask 3 (recent CJK subtask retained verbatim)
    appendUserText(session, '任务三：输出最终中文验收报告并保留当前上下文。')
    appendAssistantText(session, 3, 1, '正在整理验收结论。')

    const measurement = ctx.tokenMeter.measure(session)
    const spans = detectSubtaskSpans(session, measurement)
    expect(spans).toHaveLength(3)
    expect(spans[0]?.start).toBe(sub1Start)
    expect(spans[0]?.end).toBe(sub1End)
    expect(spans[0]?.startIdx).toBeGreaterThan(0)
    expect(spans[0]?.toolCallCount).toBe(3)
    expect(spans[0]?.completed).toBe(true)
    expect(spans[1]?.start).toBe(sub2Start)
    expect(spans[1]?.end).toBe(sub2End)
    expect(spans[1]?.toolCallCount).toBe(2)
    expect(spans[1]?.completed).toBe(true)
    expect(spans[2]?.completed).toBe(false)

    // Verify granular selection
    const granular = selectProactiveFoldRange(session, measurement, {
      retainTokens: 0,
      minSpanTokens: 100,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
      preferredMode: 'granular',
    })
    expect(granular).not.toBeNull()
    if (granular !== null) {
      expect(granular.mode).toBe('granular')
      expect(granular.start).toBe(sub1Start)
      expect(granular.end).toBe(sub1End)
      expect(granular.toolCallCount).toBe(3)
      assertZeroOrphanToolPairs(session, granular, systemSeq)
    }

    // Verify deep consolidation across both completed CJK subtasks
    const deep = selectProactiveFoldRange(session, measurement, {
      retainTokens: 0,
      minSpanTokens: 100,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
      preferredMode: 'deep',
    })
    expect(deep).not.toBeNull()
    if (deep !== null) {
      expect(deep.mode).toBe('deep')
      expect(deep.start).toBe(sub1Start)
      expect(deep.end).toBe(sub2End)
      expect(deep.spanCount).toBe(2)
      expect(deep.toolCallCount).toBe(5)
      assertZeroOrphanToolPairs(session, deep, systemSeq)
    }

    // Exact parity with pre-computed spans
    expect(selectProactiveFoldRange(session, measurement, {
      retainTokens: 0,
      minSpanTokens: 100,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
      preferredMode: 'deep',
      spans,
    })).toEqual(deep)
  })
})

describe('AgentFold marathon prefix folding minBatches & retainRecentSteps contracts', () => {
  it('enforces minBatches, retainRecentSteps, retainTokens, parity with pre-computed spans, and 0 orphan pairs', async () => {
    const { ctx, session } = await createTestSession('agent-fold-marathon-steps')
    const systemSeq = appendSystemHead(session, 'System prompt for marathon session')
    const spanStartSeq = appendUserText(session, '长程任务：连续执行 7 轮工具排查与修复。')

    // Append 7 balanced tool batches (odd steps have 2 parallel tool calls, even steps have 1)
    const batches: AppendedToolBatch[] = []
    for (let step = 1; step <= 7; step += 1) {
      const callIds = step % 2 === 1 ? [`m-${step}-a`, `m-${step}-b`] : [`m-${step}-a`]
      batches.push(appendToolBatch(session, {
        turn: 1,
        step,
        callIds,
        resultText: `第 ${step} 步工具输出内容 `.repeat(45),
      }))
    }
    appendAssistantText(session, 1, 8, '正在基于最近步骤继续推进。')

    const measurement = ctx.tokenMeter.measure(session)
    const spans = detectSubtaskSpans(session, measurement)
    expect(spans).toHaveLength(1)

    // 1. Below minBatches (7 < 8) -> null
    const belowMin = selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 80,
      minBatches: 8,
      retainRecentSteps: 3,
    })
    expect(belowMin).toBeNull()
    expect(selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 80,
      minBatches: 8,
      retainRecentSteps: 3,
      spans,
    })).toBeNull()

    // 2. minBatches clamped to retainRecentSteps + 1 (7 batches, retainRecentSteps=7 -> needs 8 -> null)
    expect(selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 80,
      minBatches: 2,
      retainRecentSteps: 7,
      spans,
    })).toBeNull()

    // 3. minBatches=6, retainRecentSteps=3 -> folds first 4 batches (steps 1..4), retains steps 5..7 verbatim
    const keep3Opts: SelectMarathonFoldOptions = {
      retainTokens: 0,
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 3,
    }
    const keep3 = selectMarathonPrefixFoldRange(session, measurement, keep3Opts)
    const keep3WithSpans = selectMarathonPrefixFoldRange(session, measurement, { ...keep3Opts, spans })
    expect(keep3WithSpans).toEqual(keep3)
    expect(keep3).not.toBeNull()
    if (keep3 !== null) {
      expect(keep3.mode).toBe('granular')
      expect(keep3.start).toBe(spanStartSeq)
      expect(keep3.end).toBe(batches[3]?.lastResultSeq)
      // Steps 1..4 tool call counts: 2 + 1 + 2 + 1 = 6
      expect(keep3.toolCallCount).toBe(6)
      expect(keep3.spanCount).toBe(1)
      assertZeroOrphanToolPairs(session, keep3, systemSeq)
    }

    // 4. minBatches=6, retainRecentSteps=5 -> folds first 2 batches (steps 1..2), retains steps 3..7 verbatim
    const keep5Opts: SelectMarathonFoldOptions = {
      retainTokens: 0,
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 5,
    }
    const keep5 = selectMarathonPrefixFoldRange(session, measurement, keep5Opts)
    const keep5WithSpans = selectMarathonPrefixFoldRange(session, measurement, { ...keep5Opts, spans })
    expect(keep5WithSpans).toEqual(keep5)
    expect(keep5).not.toBeNull()
    if (keep5 !== null) {
      expect(keep5.start).toBe(spanStartSeq)
      expect(keep5.end).toBe(batches[1]?.lastResultSeq)
      // Steps 1..2 tool call counts: 2 + 1 = 3
      expect(keep5.toolCallCount).toBe(3)
      assertZeroOrphanToolPairs(session, keep5, systemSeq)
    }

    // 5. Large retainTokens protects additional batches beyond retainRecentSteps
    const fullTokens = measurement.totalTokens
    const keepByTokens = selectMarathonPrefixFoldRange(session, measurement, {
      retainTokens: fullTokens,
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 3,
      spans,
    })
    expect(keepByTokens).toBeNull()
  })

  it('selects deep mode when marathon span continues from a prior compact-checkpoint', async () => {
    const { ctx, session } = await createTestSession('agent-fold-marathon-checkpoint')
    const systemSeq = appendSystemHead(session, 'System prompt')
    const cpSeq = appendCheckpoint(session, 'cp-marathon', '<compacted-summary>Earlier marathon prefix</compacted-summary>')

    const batches: AppendedToolBatch[] = []
    for (let step = 1; step <= 6; step += 1) {
      batches.push(appendToolBatch(session, {
        turn: 1,
        step,
        callIds: [`mc-${step}`],
        resultText: `Checkpoint continuation batch ${step} `.repeat(40),
      }))
    }

    const measurement = ctx.tokenMeter.measure(session)
    const spans = detectSubtaskSpans(session, measurement)
    const baseline = selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 2,
    })
    const withSpans = selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 80,
      minBatches: 6,
      retainRecentSteps: 2,
      spans,
    })

    expect(withSpans).toEqual(baseline)
    expect(baseline).not.toBeNull()
    if (baseline !== null) {
      expect(baseline.mode).toBe('deep')
      expect(baseline.start).toBe(cpSeq)
      expect(baseline.end).toBe(batches[3]?.lastResultSeq)
      expect(baseline.toolCallCount).toBe(4)
      assertZeroOrphanToolPairs(session, baseline, systemSeq)
    }
  })
})

describe('MeasuredSurfaceSnapshot requestHeader freshness guard', () => {
  it('reuses cached measurement when requestHeader matches and recomputes fresh when a different requestHeader is supplied at the same session.seq', async () => {
    const { ctx, session } = await createTestSession('measure-revision-header-guard')
    appendSystemHead(session, 'System prompt for header guard test')
    appendUserText(session, 'Inspect token pricing reuse under distinct request headers.')
    appendAssistantText(session, 1, 1, 'Checked header identity semantics.')

    const headerA = session.requestHeader()
    expect(headerA).toBeDefined()
    if (headerA === undefined) return

    const measureSpy = vi.spyOn(ctx.tokenMeter, 'measure')
    const cachedA = captureSurfaceMeasurement(session, ctx.tokenMeter.measure(session, headerA), headerA)
    expect(cachedA.requestHeader).toBe(headerA)

    measureSpy.mockClear()
    const reusedA = measureAtCurrentRevision(ctx.tokenMeter, session, cachedA, headerA)
    expect(reusedA).toBe(cachedA)
    expect(reusedA.requestHeader).toBe(headerA)
    expect(measureSpy).not.toHaveBeenCalled()

    const seqBefore = session.seq
    const headerB: EpochHeader = {
      config: { provider: 'alt-provider', model: 'alt-model' },
      tools: [{
        name: 'extra_header_tool',
        description: 'Additional tool schema increasing header pricing tokens',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      }],
    }
    const recomputedB = measureAtCurrentRevision(ctx.tokenMeter, session, cachedA, headerB)
    expect(session.seq).toBe(seqBefore)
    expect(recomputedB).not.toBe(cachedA)
    expect(recomputedB.requestHeader).toBe(headerB)
    expect(recomputedB.measurement.totalTokens).toBeGreaterThan(cachedA.measurement.totalTokens)
    expect(measureSpy).toHaveBeenCalledTimes(1)
    expect(measureSpy).toHaveBeenCalledWith(session, headerB)

    measureSpy.mockClear()
    expect(measureAtCurrentRevision(ctx.tokenMeter, session, recomputedB, headerB)).toBe(recomputedB)
    expect(measureSpy).not.toHaveBeenCalled()

    const defaultHeaderSnapshot = measureAtCurrentRevision(ctx.tokenMeter, session, recomputedB)
    expect(session.seq).toBe(seqBefore)
    expect(defaultHeaderSnapshot).not.toBe(recomputedB)
    expect(defaultHeaderSnapshot.requestHeader).toBeUndefined()
    expect(measureSpy).toHaveBeenCalledTimes(1)
    expect(measureSpy).toHaveBeenCalledWith(session)

    measureSpy.mockClear()
    expect(measureAtCurrentRevision(ctx.tokenMeter, session, defaultHeaderSnapshot)).toBe(defaultHeaderSnapshot)
    expect(measureSpy).not.toHaveBeenCalled()
  })
})
