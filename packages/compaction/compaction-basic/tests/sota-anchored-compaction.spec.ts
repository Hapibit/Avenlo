import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine, {
  extractStructuredAnchors,
  formatStructuredAnchors,
  selectMarathonPrefixFoldRange,
} from '@deepseek-ai/dsh-compaction-basic'
import {
  selectCompactionInstruction,
  summarizeWithLlm,
  type SummarizationInput,
  type SummaryResult,
} from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import LlmRuntime, {
  LlmAdapter,
  ReasoningEffortId,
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
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const MODEL = 'sota-compaction-model'

class ConfigurableAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly contextWindow: number,
    private readonly effortIds: readonly ReasoningEffortId[] = [],
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const firstEffort = this.effortIds[0]
    if (firstEffort === undefined) {
      return Promise.resolve({
        provider,
        id: model,
        name: model,
        context: { contextWindow: this.contextWindow },
      })
    }
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
      reasoning: {
        defaultEffort: firstEffort,
        efforts: this.effortIds.map(id => ({ id, name: String(id), description: String(id) })),
      },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Primary Request and Intent\n- Consolidated checkpoint.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class SpyCompactionEngine extends BasicCompactionEngine {
  readonly seenInputs: SummarizationInput[] = []

  protected override async summarize(input: SummarizationInput): Promise<SummaryResult> {
    this.seenInputs.push(input)
    return {
      summary: [{ type: 'text', text: '## Primary Request and Intent\n- Compacted prefix.' }],
      provider: MODEL,
      model: MODEL,
    }
  }
}

function createRuntime(
  contextWindow: number,
  withPruner = true,
  effortIds: readonly ReasoningEffortId[] = [],
): { ctx: Context; adapter: ConfigurableAdapter; pruner: ToolResultPruner | undefined } {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  const adapter = new ConfigurableAdapter(contextWindow, effortIds)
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

function appendToolTurn(
  session: Session,
  turn: number,
  callIdStr: string,
  outputChars: number,
  fillChar: string,
): void {
  const callId = ToolCallId(callIdStr)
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
    content: [{ type: 'text', text: `Turn ${turn}: inspect tool result ${callIdStr}` }],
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
  session.append('tool/result', {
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
}

describe('M6b SOTA anchored compaction, hysteresis gate, marathon fold, and adaptive maxTokens', () => {
  it('preserves constraints, modified files, and open errors across >= 3 chained deep and granular checkpoints while dropping resolved bullets', () => {
    const checkpoint1 = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<compacted-summary>',
          '## Primary Request and Intent',
          '- Build auth service.',
          '## Actions and Files',
          '- packages/auth/src/session.ts: modified token TTL helper.',
          '- packages/auth/src/readonly.ts: inspected only (unmodified).',
          '## Outcome and Decisions',
          '- Decision: keep JWT stateless without DB sessions.',
          '- Constraint: Must keep backwards compatibility with v1 cookies.',
          '- FAIL packages/auth/tests/session.spec.ts: AssertionError on clock skew.',
          '- FAIL packages/auth/tests/legacy.spec.ts: Resolved: fixed legacy parser.',
          '</compacted-summary>',
        ].join('\n'),
      }],
      source: compactCheckpointSource(CompactionId('cp-1')),
    })

    // Cycle 1 -> Cycle 2 (deep checkpoint): resolved legacy bullet dropped, modified file + constraint + open error carried.
    const cycle1Anchors = extractStructuredAnchors([checkpoint1])
    expect(cycle1Anchors.modifiedFilePaths).toContain('packages/auth/src/session.ts')
    expect(cycle1Anchors.modifiedFilePaths).not.toContain('packages/auth/src/readonly.ts')
    expect(cycle1Anchors.constraintsAndDecisions.some(c => c.includes('stateless'))).toBe(true)
    expect(cycle1Anchors.constraintsAndDecisions.some(c => c.includes('backwards compatibility'))).toBe(true)
    expect(cycle1Anchors.openErrors.some(e => e.includes('session.spec.ts'))).toBe(true)
    expect(cycle1Anchors.openErrors.some(e => e.includes('legacy.spec.ts'))).toBe(false)

    const checkpoint2 = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<compacted-summary>',
          '## Files and Code',
          '- packages/auth/src/session.ts: updated expiry margin.',
          '## Errors and Fixes',
          '- FAIL packages/auth/tests/session.spec.ts: AssertionError on clock skew.',
          '- FAIL packages/auth/tests/middleware.spec.ts: TypeError: header missing (fixed).',
          '## Critical Context',
          '- Must keep backwards compatibility with v1 cookies.',
          '- Decision: keep JWT stateless without DB sessions.',
          '</compacted-summary>',
        ].join('\n'),
      }],
      source: compactCheckpointSource(CompactionId('cp-2')),
    })

    // Delta messages after cycle 2: passes session.spec.ts, fails routes.spec.ts, adds edit_file to routes.ts.
    const deltaMessages: readonly Message[] = [
      checkpoint2,
      createMessage({
        role: 'assistant',
        content: [{
          type: 'tool-call',
          id: ToolCallId('edit-routes'),
          name: 'edit_file',
          arguments: JSON.stringify({ path: 'packages/auth/src/routes.ts' }),
        }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('pass-session'),
        content: [{ type: 'text', text: 'PASS packages/auth/tests/session.spec.ts (3 tests)' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('fail-routes'),
        content: [{ type: 'text', text: 'FAIL packages/auth/tests/routes.spec.ts\nTypeError: invalid cookie header' }],
        isError: true,
      }),
    ]

    const cycle2Anchors = extractStructuredAnchors(deltaMessages)
    expect(cycle2Anchors.modifiedFilePaths).toEqual(
      expect.arrayContaining(['packages/auth/src/session.ts', 'packages/auth/src/routes.ts']),
    )
    expect(cycle2Anchors.openErrors.some(e => e.includes('session.spec.ts'))).toBe(false)
    expect(cycle2Anchors.openErrors.some(e => e.includes('middleware.spec.ts'))).toBe(false)
    expect(cycle2Anchors.openErrors.some(e => e.includes('routes.spec.ts'))).toBe(true)
    expect(cycle2Anchors.constraintsAndDecisions.some(c => c.includes('backwards compatibility'))).toBe(true)

    // Cycle 3 checkpoint: mixes AgentFold granular headings again + another cycle -> anchors remain 100% intact.
    const checkpoint3 = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<compacted-summary>',
          '## Actions and Files',
          '- packages/auth/src/session.ts: modified expiry margin.',
          '- packages/auth/src/routes.ts: modified cookie header guard.',
          '## Outcome and Decisions',
          '- Must keep backwards compatibility with v1 cookies.',
          '- Decision: keep JWT stateless without DB sessions.',
          '- FAIL packages/auth/tests/routes.spec.ts: TypeError: invalid cookie header (unresolved)',
          '</compacted-summary>',
        ].join('\n'),
      }],
      source: compactCheckpointSource(CompactionId('cp-3')),
    })

    const cycle3Instruction = selectCompactionInstruction([checkpoint3], 'deep')
    expect(cycle3Instruction).toContain('[PRIOR CHECKPOINT] Incremental Delta-Merge Directive:')
    expect(cycle3Instruction).toContain('Extracted factual anchors')
    expect(cycle3Instruction).toContain('packages/auth/src/session.ts')
    expect(cycle3Instruction).toContain('packages/auth/src/routes.ts')
    expect(cycle3Instruction).toContain('Must keep backwards compatibility with v1 cookies.')
    expect(cycle3Instruction).toContain('routes.spec.ts')

    const rendered = formatStructuredAnchors(extractStructuredAnchors([checkpoint3]))
    expect(rendered).toContain('Modified files (edited/written): packages/auth/src/session.ts, packages/auth/src/routes.ts')
    expect(rendered).toContain('Active user constraints & decisions:')
    expect(rendered).toContain('Open errors / failing checks:')
  })

  it('enforces the pre-threshold KV-cache hysteresis floor below proactiveThreshold and bypasses it at or above proactiveThreshold', async () => {
    // 1. Small delta below hysteresis floor (8,192 chars) skips prefix replace when below proactiveThreshold.
    //    contextWindow = 20_000 -> thresholdRatio 0.8 = 16_000, progressiveMaskTokens = 11_000,
    //    proactiveThreshold (0.9 * 16_000) = 14_400.
    //    Aged output is 5,000 chars (saving ~3,690 chars < 8,192 floor), while recent turns push totalTokens
    //    into [11_000, 14_400) -> ZERO mutations!
    const smallBand = createRuntime(20_000, true)
    const smallSession = Session.create(SessionId('m6b-hysteresis-exact-skip'))
    appendToolTurn(smallSession, 1, 'aged-1', 5_000, 'A')
    appendToolTurn(smallSession, 2, 'recent-1', 21_000, 'B')
    appendToolTurn(smallSession, 3, 'recent-2', 21_000, 'C')
    smallSession.append('turn/start', { turn: 4 })

    const beforeSmallTokens = smallBand.ctx.tokenMeter.measure(smallSession).totalTokens
    expect(beforeSmallTokens).toBeGreaterThanOrEqual(11_000)
    expect(beforeSmallTokens).toBeLessThan(14_400)

    const smallEngine = new SpyCompactionEngine(smallBand.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      progressiveMaskRatio: 0.55,
      proactiveFold: { enabled: true, triggerRatio: 0.9, minSpanTokens: 4000, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    expect(await smallEngine.compactIfNeeded(mockAgent(smallSession), 'pressure', SIGNAL)).toBeNull()
    expect(smallSession.surface.replaceGeneration).toBe(0)
    expect(smallEngine.seenInputs).toHaveLength(0)

    // 2. Above floor (2 aged turns of 7,500 chars saving ~12,380 chars >= 8,192) -> commits Layer-1 masking with 0 LLM calls.
    const largeBand = createRuntime(20_000, true)
    const largeSession = Session.create(SessionId('m6b-hysteresis-commit'))
    appendToolTurn(largeSession, 1, 'aged-a', 7_500, 'A')
    appendToolTurn(largeSession, 2, 'aged-b', 7_500, 'B')
    appendToolTurn(largeSession, 3, 'recent-1', 16_000, 'C')
    appendToolTurn(largeSession, 4, 'recent-2', 16_000, 'D')
    largeSession.append('turn/start', { turn: 5 })

    const largeTokens = largeBand.ctx.tokenMeter.measure(largeSession).totalTokens
    expect(largeTokens).toBeGreaterThanOrEqual(11_000)
    expect(largeTokens).toBeLessThan(14_400)

    const largeEngine = new SpyCompactionEngine(largeBand.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      progressiveMaskRatio: 0.55,
      proactiveFold: { enabled: true, triggerRatio: 0.9, minSpanTokens: 4000, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    expect(await largeEngine.compactIfNeeded(mockAgent(largeSession), 'pressure', SIGNAL)).toBeNull()
    expect(largeSession.surface.replaceGeneration).toBeGreaterThan(0)
    expect(largeEngine.seenInputs).toHaveLength(0)

    // 3. At/above proactiveThreshold -> bypasses floor even for small (< 8,192) savings before Layer-2!
    const proactiveBand = createRuntime(15_000, true)
    const proactiveSession = Session.create(SessionId('m6b-proactive-bypass'))
    appendToolTurn(proactiveSession, 1, 'aged-small', 5_000, 'A')
    appendToolTurn(proactiveSession, 2, 'recent-1', 19_000, 'B')
    appendToolTurn(proactiveSession, 3, 'recent-2', 19_000, 'C')
    proactiveSession.append('turn/start', { turn: 4 })

    // threshold = 12_000, proactiveThreshold (0.85 * 12_000) = 10_200, totalTokens ~ 11_000 >= 10_200!
    const proactiveEngine = new SpyCompactionEngine(proactiveBand.ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      progressiveMaskRatio: 0.55,
      proactiveFold: { enabled: true, triggerRatio: 0.85, minSpanTokens: 4000, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    await proactiveEngine.compactIfNeeded(mockAgent(proactiveSession), 'pressure', SIGNAL)
    expect(proactiveSession.surface.replaceGeneration).toBeGreaterThan(0)
  })

  it('folds a single-turn marathon prefix in granular then deep mode while keeping 3 trailing batches verbatim', async () => {
    const { ctx } = createRuntime(6_000, false)
    const session = Session.create(SessionId('m6b-marathon-fold'))

    session.append('turn/start', { turn: 1 })
    session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Run a long single-turn refactor across 7 steps.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const toolResultSeqs: number[] = []
    for (let step = 1; step <= 7; step += 1) {
      const callId = ToolCallId(`marathon-${step}`)
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: `src/m-${step}.ts` }) }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step, callId, name: 'read_file', arguments: '{}' })
      const res = session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: `STEP-${step}: ` + 'M'.repeat(2_000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
      toolResultSeqs.push(Number(res.seq))
    }

    const measurement1 = ctx.tokenMeter.measure(session)
    const firstRange = selectMarathonPrefixFoldRange(session, measurement1, {
      minSpanTokens: 500,
      minBatches: 6,
      retainRecentSteps: 3,
      retainTokens: 0,
    })
    expect(firstRange).not.toBeNull()
    expect(firstRange?.mode).toBe('granular')
    expect(firstRange?.spanCount).toBe(1)

    // Execute via BasicCompactionEngine.compactIfNeeded -> folds steps 1..4 cleanly, keeping steps 5..7 verbatim!
    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.9,
      progressiveMaskRatio: 0,
      proactiveFold: { enabled: true, triggerRatio: 0.55, minSpanTokens: 500, minToolCalls: 2, retainRecentSubtasks: 1 },
    })

    const compacted1 = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(compacted1).not.toBeNull()
    expect(engine.seenInputs[0]?.foldMode).toBe('granular')

    const surfaceNumbers1 = session.surface.nodes.map(seq => Number(seq))
    for (const foldedSeq of toolResultSeqs.slice(0, 4)) {
      expect(surfaceNumbers1).not.toContain(foldedSeq)
    }
    for (const retainedSeq of toolResultSeqs.slice(4)) {
      expect(surfaceNumbers1).toContain(retainedSeq)
    }

    // Append 3 more balanced batches in the same turn (now 1 checkpoint + 6 tool batches >= 6 -> 2nd fold switches to 'deep'!).
    for (let step = 8; step <= 10; step += 1) {
      const callId = ToolCallId(`marathon-${step}`)
      session.append('step/start', { turn: 1, step })
      session.append('assistant/message', {
        turn: 1,
        step,
        stream: [],
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: `src/m-${step}.ts` }) }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step, callId, name: 'read_file', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: `STEP-${step}: ` + 'N'.repeat(2_000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step })
    }

    const measurement2 = ctx.tokenMeter.measure(session)
    const secondRange = selectMarathonPrefixFoldRange(session, measurement2, {
      minSpanTokens: 500,
      minBatches: 6,
      retainRecentSteps: 3,
      retainTokens: 0,
    })
    expect(secondRange?.mode).toBe('deep')

    const compacted2 = await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)
    expect(compacted2).not.toBeNull()
    expect(engine.seenInputs[1]?.foldMode).toBe('deep')
  })

  it('caps adaptive maxTokens to 4096..8192 for low-reasoning models while preserving modelCap for high-reasoning models', async () => {
    const lowSession = Session.create(SessionId('m6b-adaptive-low'))
    lowSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    const agent = mockAgent(lowSession)
    const baseInput: SummarizationInput = {
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'Summarize workspace work.' }], source: { kind: 'user' } }),
      ],
    }

    // Low reasoning clamps to [4096, 8192] based on ceil(spanTokens * 0.25).
    const lowCtx = createRuntime(100_000, false, [ReasoningEffortId('low'), ReasoningEffortId('high')])
    const rSmall = await summarizeWithLlm(
      lowCtx.ctx,
      { summarizationProvider: '', summarizationModel: '', maxTokens: 16_384 },
      baseInput,
      agent,
      SIGNAL,
      10_000,
    )
    const rMid = await summarizeWithLlm(
      lowCtx.ctx,
      { summarizationProvider: '', summarizationModel: '', maxTokens: 16_384 },
      baseInput,
      agent,
      SIGNAL,
      24_000,
    )
    const rLarge = await summarizeWithLlm(
      lowCtx.ctx,
      { summarizationProvider: '', summarizationModel: '', maxTokens: 16_384 },
      baseInput,
      agent,
      SIGNAL,
      60_000,
    )
    expect(rSmall.maxTokens).toBe(4_096)
    expect(rMid.maxTokens).toBe(6_000)
    expect(rLarge.maxTokens).toBe(8_192)

    // High-reasoning or unadvertised models preserve full modelCap (16_384).
    const highCtx = createRuntime(100_000, false, [ReasoningEffortId('high')])
    const rHigh = await summarizeWithLlm(
      highCtx.ctx,
      { summarizationProvider: '', summarizationModel: '', maxTokens: 16_384 },
      baseInput,
      agent,
      SIGNAL,
      24_000,
    )
    expect(rHigh.maxTokens).toBe(16_384)
  })

  it('preserves multi-line spill locators inside compacted checkpoints and pruned tool results', () => {
    const checkpointWithMultilineSpill = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<compacted-summary>',
          '## Pending Jobs',
          '- Full formatted result stored at: /tmp/trace-99.log',
          '- Follow-up line after newline',
          '</compacted-summary>',
        ].join('\n'),
      }],
      source: compactCheckpointSource(CompactionId('cp-spill-multiline')),
    })
    const prunedToolWithMultilineSpill = createToolResultMessage({
      callId: ToolCallId('spill-tool-1'),
      content: [{
        type: 'text',
        text: 'HEAD\n[... tool result middle pruned ...]Full formatted result stored at: /tmp/foo.txt\n\nTAIL',
      }],
      isError: false,
    })

    const cpAnchors = extractStructuredAnchors([checkpointWithMultilineSpill])
    expect(cpAnchors.spillLocators).toEqual(['/tmp/trace-99.log'])

    const toolAnchors = extractStructuredAnchors([prunedToolWithMultilineSpill])
    expect(toolAnchors.spillLocators).toEqual(['/tmp/foo.txt'])

    const combinedAnchors = extractStructuredAnchors([
      checkpointWithMultilineSpill,
      prunedToolWithMultilineSpill,
    ])
    expect(combinedAnchors.spillLocators).toEqual(['/tmp/trace-99.log', '/tmp/foo.txt'])
  })

  it('extracts Full tool output saved at / Full output saved paths containing ". " or ")" and retains Windows C:/ drive letters', () => {
    const messages: readonly Message[] = [
      createMessage({
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            id: ToolCallId('call-win-1'),
            name: 'read_file',
            arguments: JSON.stringify({ path: 'C:/foo/bar.ts' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('call-win-2'),
            name: 'read_file',
            arguments: JSON.stringify({ path: 'C:/Users/Dr. Smith/app (1)/out.txt' }),
          },
          {
            type: 'text',
            text: 'Inspecting C:/foo/bar.ts, D:/root.ts, and C:\\legacy\\baz.ts now.',
          },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('call-win-1'),
        content: [{
          type: 'text',
          text: [
            'Full tool output saved at: C:/Users/Dr. Smith/sub (1)/out.txt (120 lines, 4567 bytes; use `read` with offset/limit to inspect omitted lines).',
            'Full output saved: C:\\Users\\Dr. Smith\\logs\\run (2).log (11.3 KB); inspect with read_file(StartLine, EndLine)',
            '(Omitted 50000 bytes. Full formatted result stored at: /tmp/Dr. Strange/foo (1)/out.txt. Read the file.)',
            '(Full grep result stored at: spill://grep-1. Read it to see every match.)',
          ].join('\n'),
        }],
        isError: false,
      }),
    ]

    const anchors = extractStructuredAnchors(messages)
    expect(anchors.filePaths).toContain('C:/foo/bar.ts')
    expect(anchors.filePaths).toContain('C:/Users/Dr. Smith/app (1)/out.txt')
    expect(anchors.filePaths).toContain('D:/root.ts')
    expect(anchors.filePaths).toContain('C:\\legacy\\baz.ts')
    expect(anchors.spillLocators).toEqual([
      'C:/Users/Dr. Smith/sub (1)/out.txt',
      'C:\\Users\\Dr. Smith\\logs\\run (2).log',
      '/tmp/Dr. Strange/foo (1)/out.txt',
      'spill://grep-1',
    ])
  })

  it('blocks non-verification tools, negations, and linter 0-error runs from falsely clearing openErrors', () => {
    const buildHistory = (extra: readonly Message[]): readonly Message[] => [
      createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: ToolCallId('tc-run-test'), name: 'run_command', arguments: JSON.stringify({ command: 'vitest run' }) },
          { type: 'tool-call', id: ToolCallId('tc-run-tsc'), name: 'run_command', arguments: JSON.stringify({ command: 'pnpm run typecheck' }) },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-run-test'),
        content: [{ type: 'text', text: 'FAIL packages/compaction/compaction-basic/tests/broken.spec.ts\nAssertionError: mismatch' }],
        isError: true,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-run-tsc'),
        content: [{ type: 'text', text: 'packages/compaction/compaction-basic/src/index.ts(10,3): error TS2375: strict optional' }],
        isError: true,
      }),
      ...extra,
    ]

    // 1. Read/search tools (read_file, grep, glob, ls, str_replace_editor view) MUST NOT clear openErrors or record verifiedChecks.
    const readCleared = extractStructuredAnchors(buildHistory([
      createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: ToolCallId('tc-read'), name: 'read_file', arguments: JSON.stringify({ path: 'notes.log' }) },
          { type: 'tool-call', id: ToolCallId('tc-grep'), name: 'grep', arguments: JSON.stringify({ pattern: '0 errors' }) },
          { type: 'tool-call', id: ToolCallId('tc-view'), name: 'str_replace_editor', arguments: JSON.stringify({ command: 'view', path: 'notes.log' }) },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-read'),
        content: [{ type: 'text', text: 'PASS packages/compaction/compaction-basic/tests/broken.spec.ts\nall tests passed' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-grep'),
        content: [{ type: 'text', text: 'Found 0 errors and 0 failed in historical log' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-view'),
        content: [{ type: 'text', text: 'Typecheck complete: 0 errors' }],
        isError: false,
      }),
    ]))
    expect(readCleared.openErrors.some(e => e.includes('broken.spec.ts'))).toBe(true)
    expect(readCleared.openErrors.some(e => e.includes('error TS2375'))).toBe(true)
    expect(readCleared.verifiedChecks).toBeUndefined()

    // 2. Negated outcomes ("not all tests passed") MUST NOT clear test failures or record verifiedChecks.
    const negated = extractStructuredAnchors(buildHistory([
      createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('tc-bash-neg'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-bash-neg'),
        content: [{ type: 'text', text: 'Summary: not all tests passed yet.' }],
        isError: false,
      }),
    ]))
    expect(negated.openErrors.some(e => e.includes('broken.spec.ts'))).toBe(true)
    expect(negated.verifiedChecks).toBeUndefined()

    // 3. Linter "0 errors" MUST NOT clear TypeScript TS2375 build errors.
    const lintOnly = extractStructuredAnchors(buildHistory([
      createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('tc-lint'), name: 'run_command', arguments: JSON.stringify({ command: 'pnpm run lint' }) }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-lint'),
        content: [{ type: 'text', text: 'oxlint: 0 errors, 0 warnings' }],
        isError: false,
      }),
    ]))
    expect(lintOnly.openErrors.some(e => e.includes('error TS2375'))).toBe(true)

    // 4. Real verification commands (vitest + typecheck) DO clear their respective open errors.
    const realVerified = extractStructuredAnchors(buildHistory([
      createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: ToolCallId('tc-pass-tests'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) },
          { type: 'tool-call', id: ToolCallId('tc-pass-tsc'), name: 'run_command', arguments: JSON.stringify({ command: 'pnpm run typecheck' }) },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-pass-tests'),
        content: [{ type: 'text', text: 'all tests passed (0 failed)' }],
        isError: false,
      }),
      createToolResultMessage({
        callId: ToolCallId('tc-pass-tsc'),
        content: [{ type: 'text', text: 'Found 0 errors.' }],
        isError: false,
      }),
    ]))
    expect(realVerified.openErrors).toEqual([])
    expect(realVerified.verifiedChecks?.length).toBeGreaterThanOrEqual(2)
  })

  it('retains structured tool-call paths with spaces/parentheses in modifiedFilePaths while rejecting multiline, URLs, and plain prose', () => {
    const anchors = extractStructuredAnchors([
      createMessage({
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            id: ToolCallId('tc-edit-spaces'),
            name: 'edit_file',
            arguments: JSON.stringify({ filePath: 'C:/Users/Dr. Smith/app (1)/out.txt' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-bad-multiline'),
            name: 'read_file',
            arguments: JSON.stringify({ path: 'line one\nline two.txt' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-bad-url'),
            name: 'read_file',
            arguments: JSON.stringify({ path: 'https://example.com/a/b.ts' }),
          },
          {
            type: 'tool-call',
            id: ToolCallId('tc-bad-prose'),
            name: 'read_file',
            arguments: JSON.stringify({ path: 'just some plain prose words' }),
          },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    ])

    expect(anchors.filePaths).toEqual(['C:/Users/Dr. Smith/app (1)/out.txt'])
    expect(anchors.modifiedFilePaths).toEqual(['C:/Users/Dr. Smith/app (1)/out.txt'])
  })
})
