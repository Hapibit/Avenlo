import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine, {
  detectSubtaskSpans,
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
  type BasicCompactionConfig,
} from '@deepseek-ai/dsh-compaction-basic'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { resolveConfig } from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import { selectCompactionInstruction, type SummarizationInput, type SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import LlmRuntime, {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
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
const MODEL = 'agentfold-model'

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

class SpyCompactionEngine extends BasicCompactionEngine {
  readonly seenInputs: SummarizationInput[] = []

  protected override async summarize(input: SummarizationInput): Promise<SummaryResult> {
    this.seenInputs.push(input)
    return {
      summary: [{ type: 'text', text: 'compact subtask summary' }],
      provider: MODEL,
      model: MODEL,
    }
  }
}

function createRuntime(contextWindow = 1_200): Context {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  ctx.llm.registerAdapter([MODEL], new WindowAdapter(contextWindow))
  return ctx
}

function mockAgent(session: Session, status: 'idle' | 'running' = 'running'): Agent {
  return {
    session,
    status,
    options: { provider: MODEL, model: MODEL },
    runMaintenance: async <T>(fn: (sig: AbortSignal) => Promise<T>): Promise<T> => fn(new AbortController().signal),
  } as Agent
}

function appendToolHeavySubtask(session: Session, turn: number, label: string, toolRounds: number, payloadRepeat: number): void {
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
    content: [{ type: 'text', text: `Subtask ${label}: inspect and verify files` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })

  for (let step = 1; step <= toolRounds; step += 1) {
    const callId = ToolCallId(`tc-${turn}-${step}`)
    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      turn,
      step,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: `src/${label}-${step}.ts` }) }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step, callId, name: 'read_file', arguments: '{}' })
    session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `output-${label}-${step} ${'data '.repeat(payloadRepeat)}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
  }

  const finalStep = toolRounds + 1
  session.append('step/start', { turn, step: finalStep })
  session.append('assistant/message', {
    turn,
    step: finalStep,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `Completed subtask ${label}.` }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: finalStep })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('AgentFold subtask-granularity proactive context folding', () => {
  it('validates proactiveFold config strictly while keeping resolveConfig({}) defaults untouched', () => {
    expect(resolveConfig({}).proactiveFold).toBeUndefined()
    const resolved = resolveConfig({
      proactiveFold: { enabled: true, triggerRatio: 0.5, minSpanTokens: 800, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    expect(resolved.proactiveFold).toEqual({
      enabled: true,
      triggerRatio: 0.5,
      minSpanTokens: 800,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })
    expect(() => resolveConfig({ proactiveFold: { unknownKey: 1 } as never })).toThrow(/unknown key/i)
    expect(() => resolveConfig({ proactiveFold: { triggerRatio: 1 } })).toThrow(/triggerRatio/)
    expect(() => resolveConfig({ proactiveFold: { minSpanTokens: 0 } })).toThrow(/minSpanTokens/)
    expect(() => resolveConfig({ proactiveFold: { retainRecentSubtasks: 0 } })).toThrow(/retainRecentSubtasks/)
  })

  it('detects balanced subtask spans, ignores runtime-context/memory-recall interruptions, and selects granular vs deep modes', () => {
    const ctx = createRuntime(2_000)
    const session = Session.create(SessionId('agentfold-spans'))
    appendToolHeavySubtask(session, 1, 'alpha', 2, 120)
    // Inject a runtime-context user message mid-stream: MUST NOT start a spurious new subtask span
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Subtask beta: active current work' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<runtime_context>snapshot</runtime_context>' }],
      source: { kind: 'runtime-context' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 2, step: 1 })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Working on beta now.' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    const measurement = ctx.tokenMeter.measure(session)
    const spans = detectSubtaskSpans(session, measurement)
    expect(spans).toHaveLength(2)
    expect(spans[0]?.completed).toBe(true)
    expect(spans[0]?.toolCallCount).toBe(2)
    expect(spans[1]?.completed).toBe(false)
    expect(spans[1]?.toolCallCount).toBe(0)

    const granular = selectProactiveFoldRange(session, measurement, {
      retainTokens: 0,
      minSpanTokens: 100,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })
    expect(granular).not.toBeNull()
    expect(granular?.mode).toBe('granular')
    expect(granular?.start).toBe(spans[0]!.start)
    expect(granular?.end).toBe(spans[0]!.end)
    expect(granular?.spanCount).toBe(1)

    // Deep consolidation triggers when a prior checkpoint + completed subtask are both eligible
    const deepSession = Session.create(SessionId('agentfold-deep'))
    deepSession.append('turn/start', { turn: 1 })
    deepSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    deepSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    deepSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<compacted-summary>prior checkpoint</compacted-summary>' }],
      source: compactCheckpointSource(CompactionId('prior-cp')),
    }), { surfaceOp: 'append' })
    deepSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendToolHeavySubtask(deepSession, 2, 'middle', 1, 90)
    appendToolHeavySubtask(deepSession, 3, 'latest', 0, 10)

    const deepMeas = ctx.tokenMeter.measure(deepSession)
    const deepSel = selectProactiveFoldRange(deepSession, deepMeas, {
      retainTokens: 0,
      minSpanTokens: 80,
      minToolCalls: 1,
      retainRecentSubtasks: 1,
    })
    expect(deepSel?.mode).toBe('deep')
    expect(deepSel?.spanCount).toBe(2)
  })

  it('selects granular fold instructions for both English engineering and Chinese companion/study spans', () => {
    const engMessages: Message[] = [
      createUserMessage({ content: [{ type: 'text', text: 'Inspect packages/avenlo/memory/src/store.ts and run vitest' }], source: { kind: 'user' } }),
    ]
    const engGranular = selectCompactionInstruction(engMessages, 'granular')
    expect(engGranular).toContain('## Subtask Goal')
    expect(engGranular).toContain('## Actions and Files')
    expect(engGranular).toContain('AgentFold')

    const cnCompanionMessages: Message[] = [
      createUserMessage({
        content: [{ type: 'text', text: '搭子今天复习线性代数特征值推导的时候卡住了，心里有点焦虑，晚上一起再慢慢梳理一遍这个考点吧。' }],
        source: { kind: 'user' },
      }),
    ]
    const cnGranular = selectCompactionInstruction(cnCompanionMessages, 'granular')
    expect(cnGranular).toContain('## 本段话题与诉求')
    expect(cnGranular).toContain('## 涉及约定或学习要点')
  })

  it('proactively folds completed heavy subtask below thresholdTokens when enabled, leaves disabled default strictly unchanged, and supports explicit foldCompletedSubtask', async () => {
    const ctx = createRuntime(1_000)
    const session = Session.create(SessionId('agentfold-engine'))
    appendToolHeavySubtask(session, 1, 'heavy-finished', 2, 160)
    // Open turn 2 (active recent subtask)
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Now work on the new task carefully.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const measured = ctx.tokenMeter.measure(session)
    // Pick a thresholdTokens ABOVE totalTokens (e.g. contextWindow=1000, thresholdRatio=0.8 -> 800)
    // while proactiveThreshold = 800 * 0.4 = 320 is BELOW totalTokens!
    expect(measured.totalTokens).toBeLessThan(800)
    expect(measured.totalTokens).toBeGreaterThan(300)

    // 1. Default engine (proactiveFold disabled) MUST NOT compact below thresholdTokens
    const defaultEngine = new SpyCompactionEngine(ctx, {
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      auto: false,
    } satisfies BasicCompactionConfig)
    expect(await defaultEngine.compactIfNeeded(mockAgent(session, 'running'), 'pressure', SIGNAL)).toBeNull()
    expect(defaultEngine.seenInputs).toHaveLength(0)

    // 2. Opt-in proactiveFold engine folds ONLY completed subtask 1 in granular mode below thresholdTokens!
    const proactiveCtx = createRuntime(1_000)
    const proactiveEngine = new SpyCompactionEngine(proactiveCtx, {
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      auto: false,
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.35,
        minSpanTokens: 150,
        minToolCalls: 2,
        retainRecentSubtasks: 1,
      },
    })
    const result = await proactiveEngine.compactIfNeeded(mockAgent(session, 'running'), 'pressure', SIGNAL)
    expect(result).not.toBeNull()
    expect(proactiveEngine.seenInputs).toHaveLength(1)
    expect(proactiveEngine.seenInputs[0]?.foldMode).toBe('granular')

    // Active turn 2 user message MUST remain verbatim on the surface after subtask 1 was folded!
    const surfaceText = session.surface.nodes
      .map(seq => JSON.stringify(session.eventAt(seq)))
      .join('\n')
    expect(surfaceText).toContain('Now work on the new task carefully.')
    expect(surfaceText).toContain('compact subtask summary')

    // 3. Explicit foldCompletedSubtask works cleanly on an idle session too
    const idleSession = Session.create(SessionId('agentfold-idle'))
    appendToolHeavySubtask(idleSession, 1, 'idle-finished', 2, 160)
    appendToolHeavySubtask(idleSession, 2, 'idle-latest', 0, 10)
    vi.spyOn(proactiveCtx.sessions, 'flush').mockResolvedValue(true)
    const idleRes = await proactiveEngine.foldCompletedSubtask(mockAgent(idleSession, 'idle'), SIGNAL, {
      mode: 'granular',
      minSpanTokens: 150,
      minToolCalls: 2,
    })
    expect(idleRes).not.toBeNull()
    expect(proactiveEngine.seenInputs.at(-1)?.foldMode).toBe('granular')
  })

  it('skips leading runtime-context prefix from subtask spans, isolates mid-surface compact-checkpoints, avoids spanning unbalanced gaps, consolidates >=2 checkpoints, and backs off unshrinkable proactive folds below threshold', async () => {
    const ctx = createRuntime(1_500)

    // 1. Real Avenlo surface: leading runtime-context MUST NOT become a foldable standalone subtask span!
    const runtimePrefixSession = Session.create(SessionId('agentfold-runtime-prefix'))
    runtimePrefixSession.append('turn/start', { turn: 1 })
    runtimePrefixSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    runtimePrefixSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    runtimePrefixSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `<runtime_context>${'context '.repeat(400)}</runtime_context>` }],
      source: { kind: 'runtime-context' },
    }), { surfaceOp: 'append' })
    runtimePrefixSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'First real user subtask' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    runtimePrefixSession.append('step/start', { turn: 1, step: 2 })
    runtimePrefixSession.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Done with subtask 1.' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    runtimePrefixSession.append('step/end', { turn: 1, step: 2 })
    runtimePrefixSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendToolHeavySubtask(runtimePrefixSession, 2, 'second', 0, 10)

    const prefixSpans = detectSubtaskSpans(runtimePrefixSession, ctx.tokenMeter.measure(runtimePrefixSession))
    expect(prefixSpans).toHaveLength(2)
    expect(JSON.stringify(runtimePrefixSession.eventAt(prefixSpans[0]!.start))).toContain('First real user subtask')

    // 2. Mid-surface compact-checkpoint forms its own span rather than being swallowed into subtask 1,
    //    and >= 2 checkpoints trigger automatic deep consolidation even with 0 tool calls!
    const multiCpSession = Session.create(SessionId('agentfold-multi-cp'))
    multiCpSession.append('turn/start', { turn: 1 })
    multiCpSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    multiCpSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    multiCpSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Early small subtask' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    multiCpSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `<compacted-summary>cp1 ${'detail '.repeat(80)}</compacted-summary>` }],
      source: compactCheckpointSource(CompactionId('cp-1')),
    }), { surfaceOp: 'append' })
    multiCpSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `<compacted-summary>cp2 ${'detail '.repeat(80)}</compacted-summary>` }],
      source: compactCheckpointSource(CompactionId('cp-2')),
    }), { surfaceOp: 'append' })
    multiCpSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    appendToolHeavySubtask(multiCpSession, 2, 'active-tail', 0, 10)

    const multiCpMeas = ctx.tokenMeter.measure(multiCpSession)
    const multiCpSpans = detectSubtaskSpans(multiCpSession, multiCpMeas)
    expect(multiCpSpans).toHaveLength(4)
    expect(multiCpSpans[0]?.hasCheckpoint).toBe(false)
    expect(multiCpSpans[1]?.hasCheckpoint).toBe(true)
    expect(multiCpSpans[2]?.hasCheckpoint).toBe(true)

    const deepCp = selectProactiveFoldRange(multiCpSession, multiCpMeas, {
      retainTokens: 0,
      minSpanTokens: 100,
      minToolCalls: 2,
      retainRecentSubtasks: 1,
    })
    expect(deepCp?.mode).toBe('deep')
    expect(deepCp?.spanCount).toBe(3)

    // 3. Unbalanced middle span MUST NOT be swallowed by deep selection!
    const gapSession = Session.create(SessionId('agentfold-gap'))
    appendToolHeavySubtask(gapSession, 1, 'before-gap', 1, 90)
    gapSession.append('turn/start', { turn: 2 })
    gapSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Unbalanced middle subtask' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    gapSession.append('step/start', { turn: 2, step: 1 })
    gapSession.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('orphan-call'), name: 'read_file', arguments: '{}' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    gapSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'After gap subtask' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    gapSession.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('orphan-call'),
        content: [{ type: 'text', text: 'late tool result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    gapSession.append('step/end', { turn: 2, step: 1 })
    gapSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    appendToolHeavySubtask(gapSession, 3, 'tail', 0, 10)

    const gapMeas = ctx.tokenMeter.measure(gapSession)
    const gapSpans = detectSubtaskSpans(gapSession, gapMeas)
    expect(gapSpans[1]?.completed).toBe(false)
    const gapDeep = selectProactiveFoldRange(gapSession, gapMeas, {
      retainTokens: 0,
      minSpanTokens: 80,
      minToolCalls: 1,
      retainRecentSubtasks: 1,
      preferredMode: 'deep',
    })
    expect(gapDeep).not.toBeNull()
    expect(gapDeep?.end).toBe(gapSpans[0]!.end) // stops BEFORE the unbalanced middle span!

    // 4. Below-threshold proactive fold whose summary does not shrink returns null cleanly
    //    AND backs off on repeated steps instead of burning infinite LLM calls!
    class OversizedSummaryEngine extends BasicCompactionEngine {
      calls = 0
      protected override async summarize(): Promise<SummaryResult> {
        this.calls += 1
        return {
          summary: [{ type: 'text', text: 'oversized summary '.repeat(400) }],
          provider: MODEL,
          model: MODEL,
        }
      }
    }
    const backoffCtx = createRuntime(1_000)
    const backoffSession = Session.create(SessionId('agentfold-backoff'))
    appendToolHeavySubtask(backoffSession, 1, 'heavy-unshrinkable', 2, 160)
    backoffSession.append('turn/start', { turn: 2 })
    backoffSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Active turn 2' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const backoffEngine = new OversizedSummaryEngine(backoffCtx, {
      headroomTokens: 0,
      maxTokens: 1024,
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      auto: false,
      proactiveFold: { enabled: true, triggerRatio: 0.35, minSpanTokens: 150, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    expect(await backoffEngine.compactIfNeeded(mockAgent(backoffSession, 'running'), 'pressure', SIGNAL)).toBeNull()
    expect(backoffEngine.calls).toBe(1)
    // Second step on unchanged surface skips the already-failed span with 0 additional LLM calls!
    expect(await backoffEngine.compactIfNeeded(mockAgent(backoffSession, 'running'), 'pressure', SIGNAL)).toBeNull()
    expect(backoffEngine.calls).toBe(1)

    // 5. Chinese granular checkpoint headings are stripped properly during template selection
    const emptyChineseGranularOnly: Message[] = [
      createUserMessage({
        content: [{ type: 'text', text: '## 本段话题与诉求\n- （无）\n## 情绪与互动结论\n- （无）\n## 涉及约定或学习要点\n- （无）\n## 留待后续衔接\n- （无）\nFix bug in src/app.ts' }],
        source: { kind: 'user' },
      }),
    ]
    expect(selectCompactionInstruction(emptyChineseGranularOnly, 'deep')).toContain('## Primary Request and Intent')
    expect(selectCompactionInstruction(emptyChineseGranularOnly, 'deep')).toContain('English engineering prose')
  })

  it('uses an explicit whitelist for subtask boundaries, runs zero-cost toolResultPruner before LLM proactive fold, and preserves spilled output paths in instructions', async () => {
    const ctx = createRuntime(2_000)

    // 1. Leading harness context messages (agent-instructions, skill-catalog, working-directory, time-context, ptc-mode)
    //    MUST NOT form a standalone foldable span, and mid-session job-completion/agent-message/subagent-settled/skill-invocation
    //    MUST NOT split an active user subtask!
    const harnessSession = Session.create(SessionId('agentfold-whitelist'))
    harnessSession.append('turn/start', { turn: 1 })
    harnessSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    for (const preambleKind of ['agent-instructions', 'skill-catalog', 'working-directory', 'time-context', 'ptc-mode'] as const) {
      harnessSession.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `<${preambleKind}>${'rules '.repeat(80)}</${preambleKind}>` }],
        source: { kind: preambleKind } as never,
      }), { surfaceOp: 'append' })
    }
    const task1User = harnessSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Real user subtask 1' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    for (const midKind of ['job-completion', 'agent-message', 'subagent-settled', 'skill-invocation'] as const) {
      harnessSession.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `mid-session ${midKind} event` }],
        source: { kind: midKind } as never,
      }), { surfaceOp: 'append' })
    }
    harnessSession.append('step/start', { turn: 1, step: 1 })
    harnessSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Done subtask 1.' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    harnessSession.append('step/end', { turn: 1, step: 1 })
    harnessSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const task2User = harnessSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Real user subtask 2' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const harnessMeas = ctx.tokenMeter.measure(harnessSession)
    const harnessSpans = detectSubtaskSpans(harnessSession, harnessMeas)
    expect(harnessSpans).toHaveLength(2)
    expect(harnessSpans[0]?.start).toBe(task1User.seq)
    expect(harnessSpans[1]?.start).toBe(task2User.seq)

    // 2. When toolResultPruner is installed and drops tokens below proactiveThreshold,
    //    proactiveFold MUST NOT pay an auxiliary LLM summarize() call!
    const pruneCtx = createRuntime(1_400)
    const pruner = new ToolResultPruner(pruneCtx, { thresholdChars: 120, headChars: 20, tailChars: 20 })
    const pruneSpy = vi.spyOn(pruner, 'pruneSession')
    const pruneSession = Session.create(SessionId('agentfold-prune-first'))
    appendToolHeavySubtask(pruneSession, 1, 'heavy-prunable', 2, 220)
    pruneSession.append('turn/start', { turn: 2 })
    pruneSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Short turn 2' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const engine = new SpyCompactionEngine(pruneCtx, {
      headroomTokens: 0,
      maxTokens: 1_400,
      thresholdRatio: 0.85,
      retainRatio: 0.1,
      auto: false,
      proactiveFold: { enabled: true, triggerRatio: 0.35, minSpanTokens: 120, minToolCalls: 2, retainRecentSubtasks: 1 },
    })
    const beforeTokens = pruneCtx.tokenMeter.measure(pruneSession).totalTokens
    expect(beforeTokens).toBeGreaterThanOrEqual(Math.floor(1_400 * 0.85 * 0.35))
    expect(beforeTokens).toBeLessThan(Math.floor(1_400 * 0.85))

    const outcome = await engine.compactIfNeeded(mockAgent(pruneSession, 'running'), 'pressure', SIGNAL)
    expect(pruneSpy).toHaveBeenCalledTimes(1)
    expect(outcome).toBeNull()
    expect(engine.seenInputs).toHaveLength(0)
    expect(pruneCtx.tokenMeter.measure(pruneSession).totalTokens).toBeLessThan(beforeTokens)

    // 3. Both deep and granular engineering instructions preserve spilled tool-output file paths
    const engMessages: Message[] = [
      createUserMessage({ content: [{ type: 'text', text: 'Analyze build log spilled to /tmp/tool-out.log' }], source: { kind: 'user' } }),
    ]
    expect(selectCompactionInstruction(engMessages, 'deep')).toMatch(/spilled|persisted tool outputs/i)
    expect(selectCompactionInstruction(engMessages, 'granular')).toMatch(/spilled|persisted tool outputs/i)
  })

  it('folds marathon prefix on the latest span when spans.length >= 2 and keys proactive skip backoff with contentGeneration', async () => {
    const ctx = createRuntime(6_000)
    const session = Session.create(SessionId('agentfold-multi-span-marathon'))
    appendToolHeavySubtask(session, 1, 'intro', 0, 10)

    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Turn 2 marathon work across 7 steps.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const turn2ToolSeqs: number[] = []
    for (let step = 1; step <= 7; step += 1) {
      const callId = ToolCallId(`multi-marathon-${step}`)
      session.append('step/start', { turn: 2, step })
      session.append('assistant/message', {
        turn: 2,
        step,
        stream: [],
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: JSON.stringify({ path: `src/mm-${step}.ts` }) }],
          source: { kind: 'model', provider: MODEL, model: MODEL },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 2, step, callId, name: 'read_file', arguments: '{}' })
      const res = session.append('tool/result', {
        turn: 2,
        step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: `MM-${step}: ` + 'M'.repeat(2_000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 2, step })
      turn2ToolSeqs.push(Number(res.seq))
    }

    const measurement = ctx.tokenMeter.measure(session)
    const spans = detectSubtaskSpans(session, measurement)
    expect(spans).toHaveLength(2)

    const marathonRange = selectMarathonPrefixFoldRange(session, measurement, {
      minSpanTokens: 500,
      minBatches: 6,
      retainRecentSteps: 3,
      retainTokens: 0,
    })
    expect(marathonRange).not.toBeNull()
    expect(marathonRange?.start).toBe(spans[1]!.start)
    expect(marathonRange?.mode).toBe('granular')

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1_024,
      thresholdRatio: 0.9,
      progressiveMaskRatio: 0,
      proactiveFold: { enabled: true, triggerRatio: 0.55, minSpanTokens: 500, minToolCalls: 2, retainRecentSubtasks: 2 },
    })
    const folded = await engine.compactIfNeeded(mockAgent(session, 'running'), 'pressure', SIGNAL)
    expect(folded).not.toBeNull()
    const surfaceText = session.surface.nodes.map(seq => JSON.stringify(session.eventAt(seq))).join('\n')
    expect(surfaceText).toContain('Subtask intro')
    const surfaceNums = session.surface.nodes.map(seq => Number(seq))
    for (const kept of turn2ToolSeqs.slice(4)) {
      expect(surfaceNums).toContain(kept)
    }

    // contentGeneration bump after a failed proactive fold invalidates skipKey so retry is not permanently suppressed.
    class ToggleSummaryEngine extends BasicCompactionEngine {
      calls = 0
      oversized = true
      protected override async summarize(): Promise<SummaryResult> {
        this.calls += 1
        return {
          summary: [{ type: 'text', text: this.oversized ? 'huge '.repeat(500) : 'tiny summary' }],
          provider: MODEL,
          model: MODEL,
        }
      }
    }
    const genCtx = createRuntime(1_500)
    const genSession = Session.create(SessionId('agentfold-content-gen-skip'), undefined, undefined, undefined, [imageOffloadProjection])
    genSession.append('turn/start', { turn: 1 })
    genSession.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('System instructions.'),
    }, { surfaceOp: 'append' })
    genSession.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    const imgUser = genSession.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: `Subtask 1 ${'payload '.repeat(140)}` },
        { type: 'image', attachment: { attachmentId: `sha256:${'b'.repeat(64)}` as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    genSession.append('step/start', { turn: 1, step: 1 })
    genSession.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Done subtask 1.' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    genSession.append('step/end', { turn: 1, step: 1 })
    genSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    genSession.append('turn/start', { turn: 2 })
    genSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Subtask 2 active' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const toggleEngine = new ToggleSummaryEngine(genCtx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 1_024,
      thresholdRatio: 0.9,
      progressiveMaskRatio: 0,
      proactiveFold: { enabled: true, triggerRatio: 0.25, minSpanTokens: 100, minToolCalls: 0, retainRecentSubtasks: 1 },
    })
    expect(await toggleEngine.compactIfNeeded(mockAgent(genSession, 'running'), 'pressure', SIGNAL)).toBeNull()
    expect(toggleEngine.calls).toBe(1)
    // Same replaceGeneration & contentGeneration -> skipped.
    expect(await toggleEngine.compactIfNeeded(mockAgent(genSession, 'running'), 'pressure', SIGNAL)).toBeNull()
    expect(toggleEngine.calls).toBe(1)
    // image/offload bumps contentGeneration without changing replaceGeneration -> skipKey changes, retry runs!
    genSession.append('image/offload', { targets: [{ seq: imgUser.seq, imageIndexes: [0] }] })
    toggleEngine.oversized = false
    const retried = await toggleEngine.compactIfNeeded(mockAgent(genSession, 'running'), 'pressure', SIGNAL)
    expect(retried).not.toBeNull()
    expect(toggleEngine.calls).toBe(2)
  })
})
