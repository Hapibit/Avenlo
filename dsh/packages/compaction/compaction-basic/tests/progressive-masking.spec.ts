import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine, {
  DEFAULT_PROGRESSIVE_MASK_RATIO,
  extractStructuredAnchors,
  formatStructuredAnchors,
} from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
} from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import {
  selectCompactionInstruction,
  summarizeWithLlm,
  type SummarizationInput,
  type SummaryResult,
} from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const MODEL = 'progressive-model'

class WindowCaptureAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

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

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Primary Request and Intent\n- Compacted.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class SpyCompactionEngine extends BasicCompactionEngine {
  readonly seenInputs: SummarizationInput[] = []

  protected override async summarize(input: SummarizationInput): Promise<SummaryResult> {
    this.seenInputs.push(input)
    return {
      summary: [{ type: 'text', text: 'compact summary' }],
      provider: MODEL,
      model: MODEL,
    }
  }
}

function createRuntime(contextWindow: number, withPruner = true): {
  ctx: Context
  adapter: WindowCaptureAdapter
  pruner: ToolResultPruner | undefined
} {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  const adapter = new WindowCaptureAdapter(contextWindow)
  ctx.llm.registerAdapter([MODEL], adapter)
  const pruner = withPruner ? new ToolResultPruner(ctx) : undefined
  return { ctx, adapter, pruner }
}

function mockAgent(session: Session): Agent {
  return {
    session,
    status: 'running',
    options: { provider: MODEL, model: MODEL },
  } as Agent
}

function appendTurnWithToolOutput(
  session: Session,
  turn: number,
  call: string,
  outputChars: number,
  fillChar: string,
): SessionSeq {
  const callId = ToolCallId(call)
  session.append('turn/start', { turn })
  if (turn === 1) {
    session.append('system/message', {
      turn,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
  }
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn}: inspect tool output ${call}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: `src/turn-${turn}.ts` }) }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: 'read_file', arguments: '{}' })
  const toolResult = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: fillChar.repeat(outputChars) }],
      isError: false,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return toolResult.seq
}

describe('progressiveMaskRatio configuration and resolution', () => {
  it('defaults to 0.55 for standard 0.80 thresholds without altering resolveConfig({}) shape', () => {
    expect(DEFAULT_PROGRESSIVE_MASK_RATIO).toBe(0.55)
    const defaults = resolveConfig({})
    expect(defaults).not.toHaveProperty('progressiveMaskRatio')

    const policy = resolveTargetPolicy(defaults, { provider: MODEL, model: MODEL })
    const spec = resolveCompactSpec(policy, 1_000_000, 0)
    expect(spec.thresholdTokens).toBe(800_000)
    expect(spec.progressiveMaskTokens).toBe(550_000)

    // When a custom thresholdRatio <= 0.55 omits progressiveMaskRatio, default masking stays off without throwing.
    const lowThresholdPolicy = resolveTargetPolicy(
      resolveConfig({ thresholdRatio: 0.5, headroomTokens: 0, maxTokens: 1024 }),
      { provider: MODEL, model: MODEL },
    )
    expect(resolveCompactSpec(lowThresholdPolicy, 10_000, 0).progressiveMaskTokens).toBe(0)
  })

  it('supports explicit ratios, 0/false disabling, per-model overrides, and rejects invalid values', () => {
    expect(resolveConfig({ progressiveMaskRatio: false }).progressiveMaskRatio).toBe(0)
    expect(resolveConfig({ progressiveMaskRatio: 0 }).progressiveMaskRatio).toBe(0)
    expect(resolveConfig({ progressiveMaskRatio: 0.45 }).progressiveMaskRatio).toBe(0.45)

    const disabledPolicy = resolveTargetPolicy(
      resolveConfig({ progressiveMaskRatio: false, headroomTokens: 0, maxTokens: 1024 }),
      { provider: MODEL, model: MODEL },
    )
    expect(resolveCompactSpec(disabledPolicy, 10_000, 0).progressiveMaskTokens).toBe(0)

    const overridden = resolveConfig({
      headroomTokens: 0,
      maxTokens: 1024,
      progressiveMaskRatio: 0.5,
      modelPolicies: [
        { provider: MODEL, model: 'custom', thresholdRatio: 0.7, progressiveMaskRatio: 0.4 },
        { provider: MODEL, model: 'disabled', progressiveMaskRatio: false },
      ],
    })
    expect(resolveCompactSpec(
      resolveTargetPolicy(overridden, { provider: MODEL, model: 'custom' }),
      10_000,
      0,
    ).progressiveMaskTokens).toBe(4_000)
    expect(resolveCompactSpec(
      resolveTargetPolicy(overridden, { provider: MODEL, model: 'disabled' }),
      10_000,
      0,
    ).progressiveMaskTokens).toBe(0)

    const invalid: Array<[BasicCompactionConfig, RegExp]> = [
      [{ progressiveMaskRatio: -0.1 }, /progressiveMaskRatio .* number in \[0, 1\) or false/],
      [{ progressiveMaskRatio: 1 }, /progressiveMaskRatio .* number in \[0, 1\) or false/],
      [{ progressiveMaskRatio: 0.8 }, /progressiveMaskRatio \(0\.8\) must be less than the resolved thresholdRatio \(0\.8\)/],
      [{ thresholdRatio: 0.6, progressiveMaskRatio: 0.65 }, /must be less than the resolved thresholdRatio \(0\.6\)/],
      [{
        progressiveMaskRatio: 0.5,
        modelPolicies: [{ provider: MODEL, model: 'small', thresholdRatio: 0.45 }],
      }, /modelPolicies\[0\]: progressiveMaskRatio \(0\.5\) must be less than the resolved thresholdRatio \(0\.45\)/],
    ]
    for (const [cfg, pattern] of invalid) {
      expect(() => resolveConfig(cfg)).toThrow(pattern)
    }
  })
})

describe('BasicCompactionEngine pre-threshold 0-LLM progressive masking', () => {
  it('masks aged tool results between 55% and 80% pressure with 0 LLM calls, protects recent turns, and lowers metered pressure', async () => {
    // 4 turns * ~1000 tokens each (~4000 chars per tool result) -> ~4200 tokens total.
    // With contextWindow = 6500: 55% = 3575, 80% = 5200 -> sits cleanly inside [55%, 80%).
    const { ctx, pruner } = createRuntime(6_500, true)
    expect(pruner).toBeDefined()
    const agedSpy = vi.spyOn(pruner!, 'pruneAgedToolResults')
    const fullSpy = vi.spyOn(pruner!, 'pruneSession')

    const session = Session.create(SessionId('progressive-between-55-80'))
    const seq1 = appendTurnWithToolOutput(session, 1, 't1', 4_000, 'A')
    const seq2 = appendTurnWithToolOutput(session, 2, 't2', 4_000, 'B')
    const seq3 = appendTurnWithToolOutput(session, 3, 't3', 4_000, 'C')
    const seq4 = appendTurnWithToolOutput(session, 4, 't4', 4_000, 'D')
    session.append('turn/start', { turn: 5 })

    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(beforeTokens).toBeGreaterThanOrEqual(Math.floor(6_500 * 0.55))
    expect(beforeTokens).toBeLessThan(Math.floor(6_500 * 0.8))

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })

    const result = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(result).toBeNull()
    expect(engine.seenInputs).toHaveLength(0)
    expect(agedSpy).toHaveBeenCalledTimes(1)
    expect(fullSpy).not.toHaveBeenCalled()

    // Older turns (1 & 2) were masked; recent 2 user turns (3 & 4) stayed verbatim!
    expect(session.surface.nodes).not.toContain(seq1)
    expect(session.surface.nodes).not.toContain(seq2)
    expect(session.surface.nodes).toContain(seq3)
    expect(session.surface.nodes).toContain(seq4)

    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(beforeTokens)

    // Replay produces identical messages and metered token total.
    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(ctx.tokenMeter.measure(replayed).totalTokens).toBe(afterTokens)

    // Repeating pre-step check does not double-prune or trigger LLM summarization.
    const generationAfterFirst = session.surface.replaceGeneration
    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(session.surface.replaceGeneration).toBe(generationAfterFirst)
    expect(engine.seenInputs).toHaveLength(0)
  })

  it('does not mask below progressiveMaskRatio, when disabled with 0/false, or without ToolResultPruner', async () => {
    // 1. Below 55% pressure -> zero mutations.
    const low = createRuntime(20_000, true)
    const lowSession = Session.create(SessionId('progressive-below-55'))
    appendTurnWithToolOutput(lowSession, 1, 't1', 4_000, 'A')
    appendTurnWithToolOutput(lowSession, 2, 't2', 4_000, 'B')
    appendTurnWithToolOutput(lowSession, 3, 't3', 4_000, 'C')
    lowSession.append('turn/start', { turn: 4 })
    const lowEngine = new SpyCompactionEngine(low.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
    })
    expect(await lowEngine.compactIfNeeded(mockAgent(lowSession), 'pressure', SIGNAL)).toBeNull()
    expect(lowSession.surface.replaceGeneration).toBe(0)

    // 2. Disabled via progressiveMaskRatio: false or 0 -> zero mutations even between 55% and 80%.
    for (const disabledValue of [false, 0] as const) {
      const disabled = createRuntime(6_500, true)
      const disabledSession = Session.create(SessionId(`progressive-disabled-${String(disabledValue)}`))
      appendTurnWithToolOutput(disabledSession, 1, 't1', 4_000, 'A')
      appendTurnWithToolOutput(disabledSession, 2, 't2', 4_000, 'B')
      appendTurnWithToolOutput(disabledSession, 3, 't3', 4_000, 'C')
      appendTurnWithToolOutput(disabledSession, 4, 't4', 4_000, 'D')
      disabledSession.append('turn/start', { turn: 5 })
      const disabledEngine = new SpyCompactionEngine(disabled.ctx, {
        auto: false,
        headroomTokens: 0,
        maxTokens: 2048,
        thresholdRatio: 0.8,
        progressiveMaskRatio: disabledValue,
      })
      expect(await disabledEngine.compactIfNeeded(mockAgent(disabledSession), 'pressure', SIGNAL)).toBeNull()
      expect(disabledSession.surface.replaceGeneration).toBe(0)
    }

    // 3. Without ToolResultPruner composed -> clean no-op.
    const noPruner = createRuntime(6_500, false)
    const noPrunerSession = Session.create(SessionId('progressive-no-pruner'))
    appendTurnWithToolOutput(noPrunerSession, 1, 't1', 4_000, 'A')
    appendTurnWithToolOutput(noPrunerSession, 2, 't2', 4_000, 'B')
    appendTurnWithToolOutput(noPrunerSession, 3, 't3', 4_000, 'C')
    appendTurnWithToolOutput(noPrunerSession, 4, 't4', 4_000, 'D')
    noPrunerSession.append('turn/start', { turn: 5 })
    const noPrunerEngine = new SpyCompactionEngine(noPruner.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
    })
    expect(await noPrunerEngine.compactIfNeeded(mockAgent(noPrunerSession), 'pressure', SIGNAL)).toBeNull()
    expect(noPrunerSession.surface.replaceGeneration).toBe(0)
  })

  it('deduplicates identical repeated tool results with 0 LLM calls at progressive-mask and threshold pressure', async () => {
    // 1. Pre-threshold band [55%, 80%): identical outputs across 4 turns -> lossless dedup alone
    //    drops pressure below 55% and keeps the latest verbatim while avoiding lossy aged masking.
    const { ctx, pruner } = createRuntime(6_500, true)
    expect(pruner).toBeDefined()
    const dedupSpy = vi.spyOn(pruner!, 'deduplicateRepeatedToolResults')
    const agedSpy = vi.spyOn(pruner!, 'pruneAgedToolResults')
    const infoSpy = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    onTestFinished(() => { infoSpy.mockRestore() })

    const session = Session.create(SessionId('progressive-dedup-first'))
    const seq1 = appendTurnWithToolOutput(session, 1, 'd1', 4_000, 'Q')
    const seq2 = appendTurnWithToolOutput(session, 2, 'd2', 4_000, 'Q')
    const seq3 = appendTurnWithToolOutput(session, 3, 'd3', 4_000, 'Q')
    const seq4 = appendTurnWithToolOutput(session, 4, 'd4', 4_000, 'Q')
    session.append('turn/start', { turn: 5 })

    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(beforeTokens).toBeGreaterThanOrEqual(Math.floor(6_500 * 0.55))
    expect(beforeTokens).toBeLessThan(Math.floor(6_500 * 0.8))

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })

    const result = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(result).toBeNull()
    expect(engine.seenInputs).toHaveLength(0)
    expect(dedupSpy).toHaveBeenCalledTimes(1)
    expect(agedSpy).not.toHaveBeenCalled()
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('duplicate tool-result deduplication: replaced 3 duplicate tool result(s)'))
    expect(session.surface.nodes).not.toContain(seq1)
    expect(session.surface.nodes).not.toContain(seq2)
    expect(session.surface.nodes).not.toContain(seq3)
    expect(session.surface.nodes).toContain(seq4)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(beforeTokens)

    // 2. Above full threshold (>= 80%): lossless dedup runs before pruneSession and skips LLM summarization when sufficient.
    const high = createRuntime(5_000, true)
    const highDedupSpy = vi.spyOn(high.pruner!, 'deduplicateRepeatedToolResults')
    const highPruneSpy = vi.spyOn(high.pruner!, 'pruneSession')
    const highSession = Session.create(SessionId('threshold-dedup-clears'))
    appendTurnWithToolOutput(highSession, 1, 'h1', 4_000, 'W')
    appendTurnWithToolOutput(highSession, 2, 'h2', 4_000, 'W')
    appendTurnWithToolOutput(highSession, 3, 'h3', 4_000, 'W')
    const latestHigh = appendTurnWithToolOutput(highSession, 4, 'h4', 4_000, 'W')
    highSession.append('turn/start', { turn: 5 })

    expect(high.ctx.tokenMeter.measure(highSession).totalTokens).toBeGreaterThanOrEqual(Math.floor(5_000 * 0.8))
    const highEngine = new SpyCompactionEngine(high.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })
    expect(await highEngine.compactIfNeeded(mockAgent(highSession), 'pressure', SIGNAL)).toBeNull()
    expect(highDedupSpy).toHaveBeenCalledTimes(1)
    expect(highPruneSpy).not.toHaveBeenCalled()
    expect(highEngine.seenInputs).toHaveLength(0)
    expect(highSession.surface.nodes).toContain(latestHigh)
    expect(high.ctx.tokenMeter.measure(highSession).totalTokens).toBeLessThan(Math.floor(5_000 * 0.8))
  })
})

describe('Structured compaction checkpoint anchor preservation', () => {
  it('deterministically extracts file paths, open errors (dropping resolved checks), and active constraints', () => {
    const messages: Message[] = [
      createSystemMessage('System prompt with packages/ignored/system.ts and NEVER leak this'),
      createUserMessage({
        content: [{ type: 'text', text: '<runtime_context>packages/ignored/runtime.ts must not appear</runtime_context>' }],
        source: { kind: 'runtime-context' },
      }),
      createUserMessage({
        content: [{
          type: 'text',
          text: [
            'Please update packages/compaction/compaction-basic/src/index.ts and verify https://example.com/docs/api.ts.',
            'Constraint: never introduce as unknown casts and keep exactOptionalPropertyTypes passing.',
            '务必保持向后兼容，不要修改 packages/core/session/src/types.ts。',
          ].join('\n'),
        }],
        source: { kind: 'user' },
      }),
      createMessage({
        role: 'assistant',
        content: [
          { type: 'text', text: 'Decision: normalize progressiveMaskRatio false to 0 at config resolution.' },
          {
            type: 'tool-call',
            id: ToolCallId('tc-edit'),
            name: 'edit_file',
            arguments: JSON.stringify({ filePath: 'packages/compaction/compaction-basic/src/config.ts' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-test-1'),
            name: 'run_command',
            arguments: JSON.stringify({ command: 'vitest run' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-test-2'),
            name: 'run_command',
            arguments: JSON.stringify({ command: 'vitest run' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-typecheck'),
            name: 'run_command',
            arguments: JSON.stringify({ command: 'tsc -b' }),
          },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-edit'),
        content: [{ type: 'text', text: 'Updated packages/compaction/compaction-basic/src/config.ts (image/png ignored)' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-test-1'),
        content: [{ type: 'text', text: 'FAIL packages/compaction/compaction-basic/tests/old.spec.ts\nAssertionError: expected 1 to be 2' }],
        isError: true,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-test-2'),
        content: [{ type: 'text', text: 'PASS packages/compaction/compaction-basic/tests/old.spec.ts' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-typecheck'),
        content: [{ type: 'text', text: 'packages/compaction/compaction-basic/src/index.ts(42,5): error TS2375: Type is not assignable under exactOptionalPropertyTypes' }],
        isError: true,
      }),
    ]

    const anchors = extractStructuredAnchors(messages)

    expect(anchors.filePaths).toContain('packages/compaction/compaction-basic/src/index.ts')
    expect(anchors.filePaths).toContain('packages/compaction/compaction-basic/src/config.ts')
    expect(anchors.filePaths).toContain('packages/core/session/src/types.ts')
    expect(anchors.filePaths).not.toContain('packages/ignored/system.ts')
    expect(anchors.filePaths).not.toContain('https://example.com/docs/api.ts')
    expect(anchors.filePaths).not.toContain('image/png')

    // Resolved FAIL for old.spec.ts is cleared by PASS, while still-open TS2375 error remains!
    expect(anchors.openErrors.some(err => err.includes('error TS2375'))).toBe(true)
    expect(anchors.openErrors.some(err => err.includes('FAIL packages/compaction/compaction-basic/tests/old.spec.ts'))).toBe(false)

    expect(anchors.constraintsAndDecisions.some(c => c.includes('never introduce as unknown casts'))).toBe(true)
    expect(anchors.constraintsAndDecisions.some(c => c.includes('务必保持向后兼容'))).toBe(true)
    expect(anchors.constraintsAndDecisions.some(c => c.includes('Decision: normalize progressiveMaskRatio'))).toBe(true)
    expect(anchors.constraintsAndDecisions.some(c => c.includes('must not appear'))).toBe(false)

    const formatted = formatStructuredAnchors(anchors)
    expect(formatted).toContain('Modified/inspected files:')
    expect(formatted).toContain('Open errors / failing checks:')
    expect(formatted).toContain('Active user constraints & decisions:')
  })

  it('injects anchors into the trailing summarizer instruction while preserving the replayed KV prefix and companion isolation', async () => {
    const { ctx, adapter } = createRuntime(10_000, false)
    const session = Session.create(SessionId('structured-anchor-prefix'))
    const systemMsg = createSystemMessage('CONVERSATION SYSTEM')
    const userMsg = createUserMessage({
      content: [{
        type: 'text',
        text: 'Refactor packages/compaction/compaction-basic/src/summarizer.ts. Constraint: never drop exact error lines.',
      }],
      source: { kind: 'user' },
    })
    const errorResult = createToolResultMessage({
      callId: ToolCallId('tc-err'),
      content: [{ type: 'text', text: 'TypeError: cannot read properties of undefined' }],
      isError: true,
    })

    const prefix: Message[] = [systemMsg, userMsg, errorResult]
    await summarizeWithLlm(
      ctx,
      { summarizationProvider: '', summarizationModel: '', maxTokens: 512 },
      { messages: prefix },
      mockAgent(session),
    )

    expect(adapter.requests).toHaveLength(1)
    const req = adapter.requests[0]
    expect(req).toBeDefined()
    if (req === undefined) throw new Error('expected summarizer request')

    // KV prefix cache invariant: every replayed prefix message is untouched.
    expect(req.messages.slice(0, -1)).toEqual(prefix)

    const trailing = req.messages.at(-1)?.content
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('') ?? ''
    expect(trailing).toContain('## Files and Code')
    expect(trailing).toContain('packages/compaction/compaction-basic/src/summarizer.ts')
    expect(trailing).toContain('TypeError: cannot read properties of undefined')
    expect(trailing).toContain('Constraint: never drop exact error lines.')

    // Pure Chinese companion dialogue does NOT receive English engineering anchor checklist.
    const companionMessages: Message[] = [
      createUserMessage({
        content: [{ type: 'text', text: '搭子今天复习高数推导的时候有点难过，不过我们约定周末必须一起再复盘一遍错题本。' }],
        source: { kind: 'user' },
      }),
    ]
    const companionInstruction = selectCompactionInstruction(companionMessages)
    expect(companionInstruction).toContain('## 情绪脉络与关系背景')
    expect(companionInstruction).not.toContain('Extracted factual anchors')

    // Prior checkpoint boilerplate does not trigger false constraint anchors.
    const checkpointOnly: Message[] = [
      createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>## Critical Context\n- (none)\n</compacted-summary>' }],
        source: compactCheckpointSource(CompactionId('cp-empty')),
      }),
    ]
    expect(extractStructuredAnchors(checkpointOnly)).toEqual({
      filePaths: [],
      openErrors: [],
      constraintsAndDecisions: [],
    })
  })

  it('unlocks 0-LLM progressive masking at 14% and exposes active 20% compaction budget for shipped Web flagship policies', () => {
    const webFlagshipCfg = resolveConfig({
      preCompactRatio: 0.72,
      modelPolicies: [
        {
          provider: 'aliyun-bailian',
          model: 'qwen-plus',
          thresholdRatio: 0.2,
          progressiveMaskRatio: 0.14,
          headroomTokens: 32768,
          retainTokens: 24576,
          maxTokens: 16384,
        },
      ],
    })
    const qwenPolicy = resolveTargetPolicy(webFlagshipCfg, { provider: 'aliyun-bailian', model: 'qwen-plus' })
    const spec = resolveCompactSpec(qwenPolicy, 1_000_000, 0)
    expect(spec.thresholdTokens).toBe(200_000)
    expect(spec.progressiveMaskTokens).toBe(140_000)
    expect(spec.progressiveMaskTokens).toBeLessThan(spec.thresholdTokens)

    const { ctx } = createRuntime(1_000_000, true)
    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      modelPolicies: [
        {
          provider: 'aliyun-bailian',
          model: 'qwen-plus',
          thresholdRatio: 0.2,
          progressiveMaskRatio: 0.14,
          headroomTokens: 32768,
          retainTokens: 24576,
          maxTokens: 16384,
        },
      ],
    })
    const session = Session.create(SessionId('web-qwen-budget'))
    session.append('request/header', {
      header: {
        config: { provider: 'aliyun-bailian', model: 'qwen-plus' },
      },
      reason: 'initial',
    })
    session.append('request/context', {
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
      contextWindow: 1_000_000,
    })
    const agent = {
      session,
      status: 'running',
      options: { provider: 'aliyun-bailian', model: 'qwen-plus' },
    } as Agent
    expect(engine.resolveActivePressureBudgetTokens(agent)).toBe(200_000)
  })
})
