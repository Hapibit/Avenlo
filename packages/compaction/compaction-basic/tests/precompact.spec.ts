import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine, {
  PreCompactionCache,
  buildPreCompactionKey,
  computeToolsDigest,
  preCompactionKeysEqual,
} from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveProactiveFoldThresholdTokens,
  resolveTargetPolicy,
} from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import { buildSummarizationInput, selectCompactableRange } from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import type { SummarizationInput, SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'

const SIGNAL = new AbortController().signal
const PROVIDER = 'precompact-provider'
const MODEL = 'precompact-model'
const ALT_PROVIDER = 'alt-provider'
const ALT_MODEL = 'alt-model'

interface DeferredSummary {
  readonly input: SummarizationInput
  readonly signal: AbortSignal | undefined
  readonly resolve: (value: SummaryResult) => void
  readonly reject: (reason: unknown) => void
}

class WindowAdapter extends LlmAdapter {
  constructor(private readonly contextWindow: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class DeferredCompactionEngine extends BasicCompactionEngine {
  readonly calls: DeferredSummary[] = []
  autoResolve = false
  nextSummaryText = 'pre-compacted summary'

  protected override summarize(
    input: SummarizationInput,
    _agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const summaryText = this.nextSummaryText
    if (this.autoResolve) {
      const entry: DeferredSummary = {
        input,
        signal,
        resolve: () => {},
        reject: () => {},
      }
      this.calls.push(entry)
      return Promise.resolve({
        summary: [{ type: 'text', text: summaryText }],
        provider: PROVIDER,
        model: MODEL,
      })
    }

    return new Promise<SummaryResult>((resolve, reject) => {
      this.calls.push({ input, signal, resolve, reject })
    })
  }
}

function makeSummary(text: string): SummaryResult {
  return {
    summary: [{ type: 'text', text }],
    provider: PROVIDER,
    model: MODEL,
  }
}

function createRuntime(contextWindow = 10_000): { ctx: Context } {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  const adapter = new WindowAdapter(contextWindow)
  ctx.llm.registerAdapter([PROVIDER, ALT_PROVIDER], adapter)
  return { ctx }
}

function mockAgent(session: Session, provider = PROVIDER, model = MODEL): Agent {
  return {
    session,
    status: 'running',
    options: { provider, model },
  } as Agent
}

function appendTurn(
  session: Session,
  turn: number,
  userChars: number,
  assistantChars: number,
  options: {
    readonly includeHeader?: boolean
    readonly provider?: string
    readonly model?: string
    readonly tools?: ToolSchema[]
  } = {},
): void {
  const provider = options.provider ?? PROVIDER
  const model = options.model ?? MODEL
  session.append('turn/start', { turn })
  if (turn === 1) {
    session.append('system/message', {
      turn,
      step: 1,
      message: createSystemMessage('System guidance for pre-compaction tests.'),
    }, { surfaceOp: 'append' })
  }
  if (options.includeHeader === true || turn === 1) {
    session.append('request/header', {
      header: {
        config: { provider, model },
        ...options.tools === undefined ? {} : { tools: options.tools },
      },
      reason: turn === 1 ? 'initial' : 'change',
    })
  }
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `U${String(turn)}:${'u'.repeat(userChars)}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `A${String(turn)}:${'a'.repeat(assistantChars)}` }],
      source: { kind: 'model', provider, model },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/**
 * Build a session in the `[preCompactTokens, thresholdTokens)` band for a
 * `10_000`-token window (`thresholdRatio = 0.8` -> `8_000`, `preCompactRatio = 0.72` -> `5_760`,
 * `retainTokens = 2_800`).
 *
 * - Turns 1..2 (~3_000 tokens) form the compactable prefix.
 * - Turn 3 has a ~2_600-token user message and ~400-token assistant message, so
 *   `keepFromIdx` lands on Turn 3's user message both before and after a moderate
 *   Turn 4 (~2_200 tokens) pushes total pressure above `8_000`.
 */
function buildDualWatermarkSession(id: string, initialTools?: ToolSchema[]): Session {
  const session = Session.create(SessionId(id))
  appendTurn(session, 1, 3_000, 3_000, initialTools === undefined ? {} : { tools: initialTools })
  appendTurn(session, 2, 3_000, 3_000)
  appendTurn(session, 3, 10_400, 1_600)
  session.append('turn/start', { turn: 4 })
  return session
}

/** Close the open turn 4 and append a new turn, leaving turn 5 open. */
function pushOverThreshold(
  session: Session,
  userChars: number,
  assistantChars: number,
  options: {
    readonly includeHeader?: boolean
    readonly provider?: string
    readonly model?: string
    readonly tools?: ToolSchema[]
  } = {},
): void {
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
  appendTurn(session, 5, userChars, assistantChars, options)
  session.append('turn/start', { turn: 6 })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('preCompactRatio configuration and resolution', () => {
  it('defaults to disabled when omitted without altering resolveConfig({}) shape', () => {
    const defaults = resolveConfig({})
    expect(defaults).not.toHaveProperty('preCompactRatio')

    const policy = resolveTargetPolicy(defaults, { provider: PROVIDER, model: MODEL })
    const spec = resolveCompactSpec(policy, 1_000_000, 0)
    expect(spec.thresholdTokens).toBe(800_000)
    expect(spec.preCompactTokens).toBe(0)
  })

  it('computes preCompactTokens = floor(thresholdTokens * preCompactRatio), supports overrides, and rejects invalid values', () => {
    const enabled = resolveConfig({
      headroomTokens: 0,
      maxTokens: 2_048,
      preCompactRatio: 0.72,
      modelPolicies: [
        {
          provider: 'aliyun-bailian',
          model: 'qwen-plus',
          thresholdRatio: 0.2,
          headroomTokens: 32_768,
          retainTokens: 24_576,
          maxTokens: 16_384,
        },
        {
          provider: PROVIDER,
          model: 'disabled-model',
          preCompactRatio: false,
        },
      ],
    })
    expect(enabled.preCompactRatio).toBe(0.72)

    const defaultSpec = resolveCompactSpec(
      resolveTargetPolicy(enabled, { provider: PROVIDER, model: MODEL }),
      10_000,
      0,
    )
    expect(defaultSpec.thresholdTokens).toBe(8_000)
    expect(defaultSpec.preCompactTokens).toBe(Math.floor(8_000 * 0.72))

    // Works cleanly with low thresholdRatio (0.2) because preCompactRatio scales thresholdTokens.
    const qwenSpec = resolveCompactSpec(
      resolveTargetPolicy(enabled, { provider: 'aliyun-bailian', model: 'qwen-plus' }),
      1_000_000,
      0,
    )
    expect(qwenSpec.thresholdTokens).toBe(200_000)
    expect(qwenSpec.preCompactTokens).toBe(Math.floor(200_000 * 0.72))

    // Per-model `false` overrides top-level `0.72`.
    const disabledSpec = resolveCompactSpec(
      resolveTargetPolicy(enabled, { provider: PROVIDER, model: 'disabled-model' }),
      10_000,
      0,
    )
    expect(disabledSpec.preCompactTokens).toBe(0)

    // Schemastery Config accepts number, false, and omission.
    expect(BasicCompactionEngine.Config({ preCompactRatio: 0.72 }).preCompactRatio).toBe(0.72)
    expect(BasicCompactionEngine.Config({ preCompactRatio: false }).preCompactRatio).toBe(false)
    expect(BasicCompactionEngine.Config({}).preCompactRatio).toBeUndefined()

    const invalid: Array<[BasicCompactionConfig, RegExp]> = [
      [{ preCompactRatio: 0 }, /preCompactRatio \(0\) must be a number in \(0, 1\) or false/],
      [{ preCompactRatio: -0.2 }, /preCompactRatio \(-0\.2\) must be a number in \(0, 1\) or false/],
      [{ preCompactRatio: 1 }, /preCompactRatio \(1\) must be a number in \(0, 1\) or false/],
      [{ preCompactRatio: 1.5 }, /preCompactRatio \(1\.5\) must be a number in \(0, 1\) or false/],
      [{ preCompactRatio: Number.NaN }, /preCompactRatio \(NaN\) must be a number in \(0, 1\) or false/],
      [{ preCompactRatio: Number.POSITIVE_INFINITY }, /preCompactRatio \(Infinity\) must be a number in \(0, 1\) or false/],
      [{
        modelPolicies: [{ provider: PROVIDER, model: MODEL, preCompactRatio: 1 }],
      }, /modelPolicies\[0\]\.preCompactRatio \(1\) must be a number in \(0, 1\) or false/],
    ]
    for (const [cfg, pattern] of invalid) {
      expect(() => resolveConfig(cfg)).toThrow(pattern)
    }
  })
})

describe('Dual-watermark zero-stall async pre-compaction', () => {
  it('triggers asynchronously at preCompactRatio without blocking compactIfNeeded and avoids duplicate launches', async () => {
    const { ctx } = createRuntime(10_000)
    const session = buildDualWatermarkSession('precompact-non-blocking')
    const tokens = ctx.tokenMeter.measure(session).totalTokens
    expect(tokens).toBeGreaterThanOrEqual(5_760)
    expect(tokens).toBeLessThan(8_000)

    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // Returns null immediately even though summarize() is still unresolved!
    const preResult = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(preResult).toBeNull()
    expect(engine.calls).toHaveLength(1)
    expect(engine.calls[0]?.signal).toBeDefined()
    expect(engine.calls[0]?.signal?.aborted).toBe(false)
    // Pre-compaction must not mutate the durable session log or acquire compaction/start.
    expect(session.snapshotEvents().some(event => event.type === 'compaction/start')).toBe(false)

    // Calling again while still in-flight for the exact same span does not launch a second call.
    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)

    // Calling again after ready for the exact same span still does not launch a second call.
    engine.calls[0]!.resolve(makeSummary('ready background summary'))
    await flushMicrotasks()
    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)
  })

  it('consumes a ready pre-computed summary at threshold with ZERO second LLM call', async () => {
    const { ctx } = createRuntime(10_000)
    const session = buildDualWatermarkSession('precompact-ready-consume')
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // Step 1: trigger pre-compaction below threshold.
    const preRange = selectCompactableRange(session, ctx.tokenMeter.measure(session), 2_800)
    expect(preRange).not.toBeNull()
    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)

    // Resolve background summary before threshold arrives.
    engine.calls[0]!.resolve(makeSummary('instant cached checkpoint'))
    await flushMicrotasks()

    // Step 2: push total pressure >= 8_000 while keeping compactable range identical.
    pushOverThreshold(session, 4_400, 4_400)
    const afterMeasurement = ctx.tokenMeter.measure(session)
    expect(afterMeasurement.totalTokens).toBeGreaterThanOrEqual(8_000)
    expect(selectCompactableRange(session, afterMeasurement, 2_800)).toEqual(preRange)

    const result = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(result).not.toBeNull()
    expect(engine.calls).toHaveLength(1)
    expect(result?.summary).toEqual([{ type: 'text', text: 'instant cached checkpoint' }])
    expect(result?.shadowedRange).toEqual(preRange)

    // Replay consistency is preserved.
    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())

    // Direct compactRegion() also consumes a ready pre-compaction entry with zero second LLM call.
    const directSession = buildDualWatermarkSession('precompact-direct-region')
    const directRange = selectCompactableRange(directSession, ctx.tokenMeter.measure(directSession), 2_800)
    expect(directRange).not.toBeNull()
    expect(await engine.compactIfNeeded(mockAgent(directSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(2)
    engine.calls[1]!.resolve(makeSummary('direct compactRegion cached summary'))
    await flushMicrotasks()

    const directResult = await engine.compactRegion(
      directRange!.start,
      directRange!.end,
      mockAgent(directSession),
      SIGNAL,
    )
    expect(engine.calls).toHaveLength(2)
    expect(directResult.summary).toEqual([{ type: 'text', text: 'direct compactRegion cached summary' }])
  })

  it('cleanly awaits an in-flight pre-compaction if threshold arrives before it resolves, and honors caller abort', async () => {
    // 1. In-flight hit: threshold arrives before background summarize resolves.
    const { ctx } = createRuntime(10_000)
    const session = buildDualWatermarkSession('precompact-inflight-consume')
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)
    const bgSignal = engine.calls[0]!.signal!
    expect(bgSignal.aborted).toBe(false)

    // Cross threshold while call #0 is STILL pending!
    pushOverThreshold(session, 4_400, 4_400)
    const pendingCompaction = engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    await flushMicrotasks()

    // No second summarize call was started and background work was not prematurely aborted.
    expect(engine.calls).toHaveLength(1)
    expect(bgSignal.aborted).toBe(false)

    // Resolving the in-flight call immediately finishes compaction with zero extra LLM calls.
    engine.calls[0]!.resolve(makeSummary('awaited inflight summary'))
    const result = await pendingCompaction
    expect(result).not.toBeNull()
    expect(engine.calls).toHaveLength(1)
    expect(result?.summary).toEqual([{ type: 'text', text: 'awaited inflight summary' }])

    // 2. Caller abort while awaiting in-flight pre-compaction aborts background work and preserves exact reason.
    const abortSession = buildDualWatermarkSession('precompact-inflight-abort')
    expect(await engine.compactIfNeeded(mockAgent(abortSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(2)
    const abortBgSignal = engine.calls[1]!.signal!

    pushOverThreshold(abortSession, 4_400, 4_400)
    const callerAbort = new AbortController()
    const abortReason = new Error('user cancelled turn')
    const abortedCompaction = engine.compactIfNeeded(mockAgent(abortSession), 'pressure', callerAbort.signal)
    await flushMicrotasks()
    expect(abortBgSignal.aborted).toBe(false)

    callerAbort.abort(abortReason)
    await expect(abortedCompaction).rejects.toBe(abortReason)
    expect(abortBgSignal.aborted).toBe(true)
  })

  it('invalidates and aborts stale pre-compaction on replaceGeneration bump, route change, and range drift', async () => {
    const { ctx } = createRuntime(10_000)
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // Case A: Surface replaceGeneration bumped before threshold.
    const replacedSession = buildDualWatermarkSession('precompact-replace-gen')
    expect(await engine.compactIfNeeded(mockAgent(replacedSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)
    const replaceBgSignal = engine.calls[0]!.signal!

    // Mutate surface (replace Turn 1 user message -> bumps replaceGeneration).
    const firstUserSeq = replacedSession.surface.nodes[1]!
    replacedSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `U1-replaced:${'u'.repeat(3_000)}` }],
      source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: firstUserSeq, endSeq: firstUserSeq },
      sourceEventSeqs: [firstUserSeq],
    })
    expect(replacedSession.surface.replaceGeneration).toBe(1)

    pushOverThreshold(replacedSession, 4_400, 4_400)
    engine.autoResolve = true
    engine.nextSummaryText = 'fresh summary after replace'
    const replacedResult = await engine.compactIfNeeded(mockAgent(replacedSession), 'pressure', SIGNAL)
    expect(replaceBgSignal.aborted).toBe(true)
    expect(engine.calls).toHaveLength(2)
    expect(replacedResult?.summary).toEqual([{ type: 'text', text: 'fresh summary after replace' }])

    // Case B: Route change (new request/header with different provider/model).
    engine.autoResolve = false
    const routeSession = buildDualWatermarkSession('precompact-route-change')
    expect(await engine.compactIfNeeded(mockAgent(routeSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(3)
    const routeBgSignal = engine.calls[2]!.signal!

    pushOverThreshold(routeSession, 4_400, 4_400, {
      includeHeader: true,
      provider: ALT_PROVIDER,
      model: ALT_MODEL,
    })
    engine.autoResolve = true
    engine.nextSummaryText = 'fresh summary for new route'
    const routeResult = await engine.compactIfNeeded(
      mockAgent(routeSession, ALT_PROVIDER, ALT_MODEL),
      'pressure',
      SIGNAL,
    )
    expect(routeBgSignal.aborted).toBe(true)
    expect(engine.calls).toHaveLength(4)
    expect(routeResult?.summary).toEqual([{ type: 'text', text: 'fresh summary for new route' }])

    // Case C: Range drift (large Turn 5 pushes retain window forward so [start, end] expands).
    engine.autoResolve = false
    const driftSession = buildDualWatermarkSession('precompact-range-drift')
    const rangeBeforeDrift = selectCompactableRange(driftSession, ctx.tokenMeter.measure(driftSession), 2_800)
    expect(await engine.compactIfNeeded(mockAgent(driftSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(5)
    const driftBgSignal = engine.calls[4]!.signal!

    pushOverThreshold(driftSession, 7_000, 7_000)
    const rangeAfterDrift = selectCompactableRange(driftSession, ctx.tokenMeter.measure(driftSession), 2_800)
    expect(rangeAfterDrift).not.toEqual(rangeBeforeDrift)

    engine.autoResolve = true
    engine.nextSummaryText = 'fresh summary after drift'
    const driftResult = await engine.compactIfNeeded(mockAgent(driftSession), 'pressure', SIGNAL)
    expect(driftBgSignal.aborted).toBe(true)
    expect(engine.calls).toHaveLength(6)
    expect(driftResult?.summary).toEqual([{ type: 'text', text: 'fresh summary after drift' }])
  })

  it('never crashes on background failure and gracefully falls back to normal summarization', async () => {
    const { ctx } = createRuntime(10_000)
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warnSpy.mockRestore() })

    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // Case 1: Background failure settles BEFORE threshold arrives.
    const sessionA = buildDualWatermarkSession('precompact-fail-before')
    expect(await engine.compactIfNeeded(mockAgent(sessionA), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)

    engine.calls[0]!.reject(new Error('transient upstream 503'))
    await flushMicrotasks()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('background pre-compaction failed: transient upstream 503'))

    pushOverThreshold(sessionA, 4_400, 4_400)
    engine.autoResolve = true
    engine.nextSummaryText = 'fallback summary A'
    const resultA = await engine.compactIfNeeded(mockAgent(sessionA), 'pressure', SIGNAL)
    expect(engine.calls).toHaveLength(2)
    expect(resultA?.summary).toEqual([{ type: 'text', text: 'fallback summary A' }])

    // Case 2: Background failure settles WHILE threshold is awaiting the in-flight entry.
    engine.autoResolve = false
    const sessionB = buildDualWatermarkSession('precompact-fail-inflight')
    expect(await engine.compactIfNeeded(mockAgent(sessionB), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(3)

    pushOverThreshold(sessionB, 4_400, 4_400)
    const pendingB = engine.compactIfNeeded(mockAgent(sessionB), 'pressure', SIGNAL)
    await flushMicrotasks()

    engine.autoResolve = true
    engine.nextSummaryText = 'fallback summary B'
    engine.calls[2]!.reject(new Error('inflight timeout'))

    const resultB = await pendingB
    expect(engine.calls).toHaveLength(4)
    expect(resultB?.summary).toEqual([{ type: 'text', text: 'fallback summary B' }])
  })

  it('aborts and cleans up entries on session disposal, superseded idle transition, and plugin teardown', async () => {
    const { ctx } = createRuntime(10_000)
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // 1. session/disposed aborts active background work immediately.
    const disposedSession = buildDualWatermarkSession('precompact-session-dispose')
    expect(await engine.compactIfNeeded(mockAgent(disposedSession), 'pressure', SIGNAL)).toBeNull()
    const disposedBgSignal = engine.calls[0]!.signal!
    expect(disposedBgSignal.aborted).toBe(false)
    ctx.emit('session/disposed', disposedSession)
    expect(disposedBgSignal.aborted).toBe(true)

    // 2. agent/status === 'idle' keeps a valid entry, but aborts a superseded entry.
    const idleSession = buildDualWatermarkSession('precompact-idle-lifecycle')
    const idleAgent = mockAgent(idleSession)
    expect(await engine.compactIfNeeded(idleAgent, 'pressure', SIGNAL)).toBeNull()
    const idleBgSignal = engine.calls[1]!.signal!
    ctx.emit('agent/status', { agent: idleAgent, status: 'idle' })
    expect(idleBgSignal.aborted).toBe(false)

    // Supersede by switching route, then emit idle -> aborted!
    idleSession.append('request/header', {
      header: { config: { provider: ALT_PROVIDER, model: ALT_MODEL } },
      reason: 'change',
    })
    ctx.emit('agent/status', { agent: idleAgent, status: 'idle' })
    expect(idleBgSignal.aborted).toBe(true)

    // 3. Plugin fiber disposal aborts all remaining in-flight work.
    const teardownSession = buildDualWatermarkSession('precompact-plugin-dispose')
    expect(await engine.compactIfNeeded(mockAgent(teardownSession), 'pressure', SIGNAL)).toBeNull()
    const teardownBgSignal = engine.calls[2]!.signal!
    expect(teardownBgSignal.aborted).toBe(false)
    await ctx.fiber.dispose()
    expect(teardownBgSignal.aborted).toBe(true)
  })

  it('leaves pre-compaction completely inactive when preCompactRatio is omitted or false', async () => {
    for (const ratio of [undefined, false] as const) {
      const { ctx } = createRuntime(10_000)
      const session = buildDualWatermarkSession(`precompact-off-${String(ratio)}`)
      const engine = new DeferredCompactionEngine(ctx, {
        auto: false,
        headroomTokens: 0,
        maxTokens: 2_048,
        thresholdRatio: 0.8,
        retainTokens: 2_800,
        ...ratio === undefined ? {} : { preCompactRatio: ratio },
      })
      expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
      expect(engine.calls).toHaveLength(0)
    }
  })

  it('evicts idle ready entries via .unref() TTL timer and computes deterministic keys', async () => {
    const cache = new PreCompactionCache({ ttlMs: 25 })
    onTestFinished(() => { cache.dispose() })

    const session = buildDualWatermarkSession('precompact-ttl')
    const nodes = session.surface.nodes.slice(1, 5)
    const key1 = buildPreCompactionKey(session, nodes[0]!, nodes.at(-1)!, nodes, `${PROVIDER}/${MODEL}`)
    const key2 = buildPreCompactionKey(session, nodes[0]!, nodes.at(-1)!, nodes, `${PROVIDER}/${MODEL}`)
    expect(preCompactionKeysEqual(key1, key2)).toBe(true)

    expect(cache.start(session, key1, async () => makeSummary('ttl summary'))).toBe(true)
    await flushMicrotasks()
    expect(cache.hasMatching(session, key1)).toBe(true)
    expect(cache.size).toBe(1)

    await vi.waitFor(() => {
      expect(cache.size).toBe(0)
    }, { timeout: 500 })
    expect(cache.hasMatching(session, key1)).toBe(false)
  })

  it('invalidates and aborts cached pre-compaction when request/header tools change under the same provider/model and replaceGeneration', async () => {
    const { ctx } = createRuntime(10_000)
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    const initialTools: ToolSchema[] = [
      {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ]
    const updatedTools: ToolSchema[] = [
      ...initialTools,
      {
        name: 'write_file',
        description: 'Write a file to disk',
        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
        deferLoading: true,
      },
    ]

    // 1. Key digest sensitivity: no-tools vs tool catalog vs description/parameter/deferLoading changes.
    const emptySession = Session.create(SessionId('tools-digest-empty'))
    expect(computeToolsDigest(emptySession)).toBe('no-tools')

    const session = buildDualWatermarkSession('precompact-tools-drift', initialTools)
    const nodes = session.surface.nodes.slice(1, 5)
    const keyBefore = buildPreCompactionKey(session, nodes[0]!, nodes.at(-1)!, nodes, `${PROVIDER}/${MODEL}`)
    expect(keyBefore.toolsDigest).not.toBe('no-tools')

    // Start background pre-compaction under initialTools.
    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)
    expect(engine.calls[0]?.input.tools).toEqual(initialTools)
    const staleBgSignal = engine.calls[0]!.signal!
    expect(staleBgSignal.aborted).toBe(false)

    // Update header.tools under the EXACT SAME provider/model and replaceGeneration (0).
    const genBefore = session.surface.replaceGeneration
    pushOverThreshold(session, 4_400, 4_400, {
      includeHeader: true,
      provider: PROVIDER,
      model: MODEL,
      tools: updatedTools,
    })
    expect(session.surface.replaceGeneration).toBe(genBefore)

    const keyAfter = buildPreCompactionKey(session, nodes[0]!, nodes.at(-1)!, nodes, `${PROVIDER}/${MODEL}`)
    expect(keyAfter.toolsDigest).not.toBe(keyBefore.toolsDigest)
    expect(preCompactionKeysEqual(keyBefore, keyAfter)).toBe(false)

    // Crossing threshold MUST invalidate & abort the stale entry and run summarize() with updatedTools!
    engine.autoResolve = true
    engine.nextSummaryText = 'fresh summary with updated tools'
    const result = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(staleBgSignal.aborted).toBe(true)
    expect(engine.calls).toHaveLength(2)
    expect(engine.calls[1]?.input.tools).toEqual(updatedTools)
    expect(result?.summary).toEqual([{ type: 'text', text: 'fresh summary with updated tools' }])

    // 2. Live session/event (request/header) and agent/status === 'idle' both abort on tool-catalog drift (e.g. deferLoading toggle).
    engine.autoResolve = false
    const liveSession = buildDualWatermarkSession('precompact-tools-live-event', initialTools)
    const liveAgent = mockAgent(liveSession)
    expect(await engine.compactIfNeeded(liveAgent, 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(3)
    const liveBgSignal = engine.calls[2]!.signal!
    expect(liveBgSignal.aborted).toBe(false)

    const deferToggledTools: ToolSchema[] = [{
      ...initialTools[0]!,
      deferLoading: true,
    }]
    const headerEvent = liveSession.append('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL }, tools: deferToggledTools },
      reason: 'change',
    })
    ctx.emit('session/event', liveSession, headerEvent)
    expect(liveBgSignal.aborted).toBe(true)

    // 3. Idle transition also aborts when tools changed without a session/event listener firing.
    const idleSession = buildDualWatermarkSession('precompact-tools-idle', initialTools)
    const idleAgent = mockAgent(idleSession)
    expect(await engine.compactIfNeeded(idleAgent, 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(4)
    const idleBgSignal = engine.calls[3]!.signal!
    expect(idleBgSignal.aborted).toBe(false)

    idleSession.append('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL } },
      reason: 'change',
    })
    ctx.emit('agent/status', { agent: idleAgent, status: 'idle' })
    expect(idleBgSignal.aborted).toBe(true)
  })

  it('invalidates pre-compaction cache on image/offload events inside the span and still launches pre-compaction after proactiveFold if above preCompactTokens', async () => {
    const { ctx } = createRuntime(10_000)
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
    })

    // 1. image/offload inside [start, end] invalidates and aborts active background pre-compaction immediately via session/event.
    const offloadSession = Session.create(SessionId('precompact-image-offload'), undefined, undefined, undefined, [imageOffloadProjection])
    offloadSession.append('turn/start', { turn: 1 })
    offloadSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System guidance for pre-compaction tests.'),
    }, { surfaceOp: 'append' })
    offloadSession.append('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL } },
      reason: 'initial',
    })
    const imgMsg = offloadSession.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: `U1:${'u'.repeat(3_000)}` },
        { type: 'image', attachment: { attachmentId: `sha256:${'c'.repeat(64)}` as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    offloadSession.append('step/start', { turn: 1, step: 1 })
    offloadSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `A1:${'a'.repeat(3_000)}` }],
        source: { kind: 'model', provider: PROVIDER, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    offloadSession.append('step/end', { turn: 1, step: 1 })
    offloadSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendTurn(offloadSession, 2, 3_000, 3_000)
    appendTurn(offloadSession, 3, 10_400, 1_600)
    offloadSession.append('turn/start', { turn: 4 })

    expect(await engine.compactIfNeeded(mockAgent(offloadSession), 'pressure', SIGNAL)).toBeNull()
    expect(engine.calls).toHaveLength(1)
    const imgBgSignal = engine.calls[0]!.signal!
    expect(imgBgSignal.aborted).toBe(false)

    const offloadEvent = offloadSession.append('image/offload', {
      targets: [{ seq: imgMsg.seq, imageIndexes: [0] }],
    })
    ctx.emit('session/event', offloadSession, offloadEvent)
    expect(imgBgSignal.aborted).toBe(true)

    // 2. When proactiveFold runs while post-fold tokens remain >= preCompactTokens, pre-compaction is still launched!
    const { ctx: foldCtx } = createRuntime(10_000)
    const foldEngine = new DeferredCompactionEngine(foldCtx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8,
      retainTokens: 2_800,
      preCompactRatio: 0.72,
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.65,
        minSpanTokens: 500,
        minToolCalls: 0,
        retainRecentSubtasks: 1,
      },
    })
    // Turn 1 (~1,400 tokens) is folded by proactiveFold; Turns 2..3 (~6,000 tokens) stay >= preCompactTokens!
    const foldSession = Session.create(SessionId('precompact-after-proactive'))
    appendTurn(foldSession, 1, 2_800, 2_800)
    appendTurn(foldSession, 2, 6_000, 6_000)
    appendTurn(foldSession, 3, 10_400, 1_600)
    foldSession.append('turn/start', { turn: 4 })

    foldEngine.autoResolve = true
    const foldResult = await foldEngine.compactIfNeeded(mockAgent(foldSession), 'pressure', SIGNAL)
    expect(foldResult).not.toBeNull()
    // Call 1 was proactiveFold; because post-fold tokens stay >= preCompactTokens, call 2 started background pre-compaction!
    expect(foldEngine.calls).toHaveLength(2)
    expect(foldEngine.calls[0]?.input.foldMode).toBe('granular')
    expect(foldEngine.calls[1]?.input.foldMode).toBeUndefined()
  })

  it('orders preCompactRatio strictly below proactiveFold.triggerRatio in all shipped Web presets without artificial low maxThresholdTokens caps', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
    for (const preset of ['standard', 'ptc', 'cordis', 'super-agent', 'minimal'] as const) {
      const yaml = readFileSync(resolve(repoRoot, `packages/bundle/web-app/presets/${preset}.patch.yml`), 'utf8')
      const thresholdMatch = /^\s+thresholdRatio:\s*([0-9.]+)\s*$/mu.exec(yaml)
      const maskMatch = /^\s+progressiveMaskRatio:\s*([0-9.]+)\s*$/mu.exec(yaml)
      const preCompactMatch = /^\s+preCompactRatio:\s*([0-9.]+)\s*$/mu.exec(yaml)
      const proactiveMatch = /^\s+proactiveFold:\s*\r?\n\s+enabled:\s*(true|false)\s*\r?\n\s+triggerRatio:\s*([0-9.]+)\s*$/mu.exec(yaml)
      expect(thresholdMatch, `${preset} thresholdRatio`).not.toBeNull()
      expect(maskMatch, `${preset} progressiveMaskRatio`).not.toBeNull()
      expect(preCompactMatch, `${preset} preCompactRatio`).not.toBeNull()

      const thresholdRatio = Number(thresholdMatch![1])
      const progressiveMaskRatio = Number(maskMatch![1])
      const preCompactRatio = Number(preCompactMatch![1])
      expect(thresholdRatio).toBe(0.9)
      expect(progressiveMaskRatio).toBe(0.72)
      expect(preCompactRatio).toBe(0.85)
      // Normalized against thresholdTokens: progressiveMask (0.72/0.90 = 0.80) < preCompact (0.85)
      expect(progressiveMaskRatio / thresholdRatio).toBeLessThan(preCompactRatio)

      expect(yaml).not.toContain('maxProgressiveMaskTokens:')
      expect(yaml).not.toContain('maxThresholdTokens:')
      expect(yaml).not.toContain('maxRetainTokens:')

      if (preset === 'minimal') {
        expect(proactiveMatch, 'minimal omits proactiveFold').toBeNull()
      } else {
        expect(proactiveMatch, `${preset} proactiveFold`).not.toBeNull()
        const proactiveEnabled = proactiveMatch![1] === 'true'
        const triggerRatio = Number(proactiveMatch![2])
        expect(proactiveEnabled).toBe(true)
        expect(triggerRatio).toBe(preset === 'super-agent' ? 0.9 : 0.92)
        expect(preCompactRatio).toBeLessThan(triggerRatio)

        // Verify the full 4-stage monotonic token ladder across realistic context windows.
        const resolved = resolveConfig({
          thresholdRatio,
          progressiveMaskRatio,
          headroomTokens: 32_768,
          maxReservedCompletionTokens: 32_768,
          preCompactRatio,
          retainRatio: 0.14,
          maxTokens: 16_384,
          proactiveFold: { enabled: true, triggerRatio },
        })
        const policy = resolveTargetPolicy(resolved, { provider: PROVIDER, model: MODEL })
        for (const [windowTokens, reserved] of [[128_000, 16_384], [131_072, 8_192], [200_000, 32_768], [1_000_000, 16_384]] as const) {
          const spec = resolveCompactSpec(policy, windowTokens, reserved)
          const proactiveTokens = resolveProactiveFoldThresholdTokens(spec.thresholdTokens, resolved.proactiveFold)
          expect(proactiveTokens).toBeDefined()
          expect(spec.progressiveMaskTokens).toBeGreaterThan(0)
          expect(spec.progressiveMaskTokens).toBeLessThan(spec.preCompactTokens)
          expect(spec.preCompactTokens).toBeLessThan(proactiveTokens!)
          expect(proactiveTokens!).toBeLessThan(spec.thresholdTokens)
        }
      }
    }

    // resolveProactiveFoldThresholdTokens enforces disabled, tiny-threshold, and strictly-below-threshold bounds.
    expect(resolveProactiveFoldThresholdTokens(10_000, undefined)).toBeUndefined()
    expect(resolveProactiveFoldThresholdTokens(10_000, {
      enabled: false,
      triggerRatio: 0.9,
      minSpanTokens: 1500,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })).toBeUndefined()
    expect(resolveProactiveFoldThresholdTokens(1, {
      enabled: true,
      triggerRatio: 0.5,
      minSpanTokens: 1500,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })).toBeUndefined()
    expect(resolveProactiveFoldThresholdTokens(2, {
      enabled: true,
      triggerRatio: 0.1,
      minSpanTokens: 1500,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })).toBe(1)
    expect(resolveProactiveFoldThresholdTokens(1_000_000, {
      enabled: true,
      triggerRatio: 1 - Number.EPSILON / 2,
      minSpanTokens: 1500,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })).toBe(999_999)
  })

  it('preserves KV prefix (no contentGeneration churn) and un-starves PreCompactionCache in [preCompactRatio, proactiveFold), and skips input rebuild on hit', async () => {
    const { ctx } = createRuntime(10_000)
    new ToolResultPruner(ctx, { thresholdChars: 500, headChars: 120, tailChars: 80 })
    const engine = new DeferredCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2_048,
      thresholdRatio: 0.8, // 8_000 tokens
      retainTokens: 2_400,
      preCompactRatio: 0.72, // 5_760 tokens
      progressiveMaskRatio: 0.55, // 4_400 tokens
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.85, // 6_800 tokens
        minSpanTokens: 500,
        minToolCalls: 0,
        retainRecentSubtasks: 1,
      },
    })

    // Turn 1 includes a moderate 1,600-char (~400 token) tool result; total sits in [5_760, 6_800).
    const session = Session.create(SessionId('precompact-kv-unstarved'))
    session.append('turn/start', { turn: 1 })
    session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('KV cache preservation system prompt.'),
    }, { surfaceOp: 'append' })
    session.append('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL } },
      reason: 'initial',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `U1:${'u'.repeat(7_600)}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const callId = ToolCallId('kv-call-1')
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"a.ts"}' }],
        source: { kind: 'model', provider: PROVIDER, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'read_file', arguments: '{"path":"a.ts"}' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'LOG_DATA\n'.repeat(180) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendTurn(session, 2, 7_600, 1_200)
    appendTurn(session, 3, 7_600, 1_200)
    session.append('turn/start', { turn: 4 })

    const tokensBefore = ctx.tokenMeter.measure(session).totalTokens
    expect(tokensBefore).toBeGreaterThanOrEqual(5_760)
    expect(tokensBefore).toBeLessThan(6_800)

    // Progressive masking yields inside [preCompactRatio, proactiveFold) so contentGeneration stays 0 (no startsSeries=true)
    // and PreCompactionCache warms cleanly without starvation!
    const preResult = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(preResult).toBeNull()
    expect(session.surface.contentGeneration).toBe(0)
    expect(engine.calls).toHaveLength(1)

    engine.calls[0]!.resolve(makeSummary('warm kv-preserved summary'))
    await flushMicrotasks()

    // Consuming a ready cache entry via compactRegion lazily skips buildSummarizationInput / deriveEventMessage.
    const range = selectCompactableRange(session, ctx.tokenMeter.measure(session), 2_400)
    expect(range).not.toBeNull()
    const deriveSpy = vi.spyOn(session, 'deriveEventMessage')
    onTestFinished(() => { deriveSpy.mockRestore() })

    const regionResult = await engine.compactRegion(range!.start, range!.end, mockAgent(session), SIGNAL)
    expect(engine.calls).toHaveLength(1)
    expect(regionResult.summary).toEqual([{ type: 'text', text: 'warm kv-preserved summary' }])
    expect(deriveSpy).not.toHaveBeenCalled()

    // buildSummarizationInput excludes duplicate system head if system seq appears in shadowedSeqs.
    const rebuilt = buildSummarizationInput(session, session.surface.nodes)
    const systemCount = rebuilt.messages.filter(m => m.role === 'system').length
    expect(systemCount).toBe(1)
  })

  it('hashes actual block content so same-length surface updates produce distinct rangeDigests and invalidate cache', async () => {
    const sessionA = Session.create(SessionId('precompact-digest-a'))
    const seqA1 = sessionA.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'ALLOW' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const seqA2 = sessionA.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('tc-1'), name: 'gate', arguments: '{"v":"11111"}' }],
        source: { kind: 'model', provider: PROVIDER, model: MODEL },
      }),
    }, { surfaceOp: 'append' }).seq

    const sessionB = Session.create(SessionId('precompact-digest-b'))
    const seqB1 = sessionB.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'BLOCK' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const seqB2 = sessionB.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('tc-1'), name: 'gate', arguments: '{"v":"99999"}' }],
        source: { kind: 'model', provider: PROVIDER, model: MODEL },
      }),
    }, { surfaceOp: 'append' }).seq

    const keyA = buildPreCompactionKey(sessionA, seqA1, seqA2, [seqA1, seqA2], `${PROVIDER}/${MODEL}`)
    const keyB = buildPreCompactionKey(sessionB, seqB1, seqB2, [seqB1, seqB2], `${PROVIDER}/${MODEL}`)
    expect(keyA.rangeDigest).not.toBe(keyB.rangeDigest)
    expect(preCompactionKeysEqual(keyA, keyB)).toBe(false)

    const cache = new PreCompactionCache({ ttlMs: 0 })
    onTestFinished(() => { cache.dispose() })
    cache.start(sessionA, keyA, async () => makeSummary('summary-of-ALLOW'))
    await flushMicrotasks()
    expect(await cache.consume(sessionA, keyB)).toBeNull()
  })
})
