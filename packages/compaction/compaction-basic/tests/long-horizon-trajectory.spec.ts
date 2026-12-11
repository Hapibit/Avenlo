import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine, {
  extractStructuredAnchors,
  formatStructuredAnchors,
} from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import {
  TargetPressureConfigError,
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
} from '@deepseek-ai/dsh-compaction-basic/src/config.ts'
import {
  selectCompactionInstruction,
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
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const PROVIDER = 'aliyun-bailian'
const MODEL = 'qwen-plus'

class Qwen1MAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly contextWindow = 1_000_000) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      defaultMaxTokens: 16_384,
      context: { contextWindow: this.contextWindow },
      reasoning: {
        defaultEffort: ReasoningEffortId('high'),
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const spanMessages: Message[] = options.messages.slice(0, -1).map((msg: RequestMessage): Message => (
      msg.id !== undefined
        ? msg
        : createUserMessage({ content: [...msg.content], source: { kind: 'user' } })
    ))
    const anchors = extractStructuredAnchors(spanMessages)
    const summaryText = buildAnchoredSummary(anchors)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: summaryText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function buildAnchoredSummary(anchors: ReturnType<typeof extractStructuredAnchors>): string {
  const modified = anchors.modifiedFilePaths ?? []
  const symbols = anchors.symbolsAndIdentifiers ?? []
  const checks = anchors.verifiedChecks ?? []
  const spills = anchors.spillLocators ?? []
  const emotional = anchors.emotionalAndRelationalAnchors ?? []
  const nextSteps = anchors.nextSteps ?? []

  return [
    '## Primary Request and Intent',
    '- Optimize long-horizon compaction and fix 1M-window trigger thresholds while keeping companion continuity.',
    '## Key Technical Concepts',
    `- Symbols: ${symbols.length > 0 ? symbols.join(', ') : '(none)'}`,
    '## Files and Code',
    ...anchors.filePaths.slice(0, 12).map(path => (
      modified.includes(path)
        ? `- ${path}: modified during session`
        : `- ${path}: inspected`
    )),
    '## Errors and Fixes',
    ...(anchors.openErrors.length > 0
      ? anchors.openErrors.map(err => `- ${err}`)
      : ['- (none)']),
    ...(checks.length > 0 ? checks.map(chk => `- Resolved / verified: ${chk}`) : []),
    '## Pending Jobs',
    ...(nextSteps.length > 0 ? nextSteps.map(step => `- ${step}`) : ['- Finish final CI sweep']),
    '## Current Work',
    '- Consolidated earlier coding, research, and companion turns cleanly.',
    '## Next Step',
    nextSteps[0] !== undefined ? `- ${nextSteps[0]}` : '- Verify open TS error and celebrate after CI passes',
    '## Critical Context',
    ...anchors.constraintsAndDecisions.map(item => `- ${item}`),
    ...emotional.map(item => `- ${item}`),
    ...spills.map(loc => `- Full formatted result stored at: ${loc}`),
  ].join('\n')
}

class AnchorCapturingEngine extends BasicCompactionEngine {
  readonly seenInputs: SummarizationInput[] = []
  readonly seenInstructions: string[] = []
  readonly replayedPrefixMatches: boolean[] = []

  protected override async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
    spanTokens?: number,
  ): Promise<SummaryResult> {
    this.seenInputs.push(input)
    this.seenInstructions.push(selectCompactionInstruction(input.messages, input.foldMode))
    const currentSurface = agent.session.deriveMessages()
    const prefixMatches = input.messages.every((msg, idx) => (
      JSON.stringify(msg) === JSON.stringify(currentSurface[idx])
    ))
    this.replayedPrefixMatches.push(prefixMatches)
    const result = await super.summarize(input, agent, signal, spanTokens)
    return result
  }
}

function createRuntime(contextWindow = 1_000_000): {
  ctx: Context
  adapter: Qwen1MAdapter
  pruner: ToolResultPruner
} {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  const adapter = new Qwen1MAdapter(contextWindow)
  ctx.llm.registerAdapter([PROVIDER], adapter)
  const pruner = new ToolResultPruner(ctx, {
    thresholdChars: 8192,
    headChars: 4096,
    tailChars: 1024,
  })
  return { ctx, adapter, pruner }
}

function mockAgent(session: Session): Agent {
  return {
    session,
    status: 'running',
    options: { provider: PROVIDER, model: MODEL },
  } as Agent
}

function makeCodePayload(filePath: string, version: number, bodyChars: number): string {
  const header = `// ${filePath} v${version}\nexport function resolveCompactSpec() { return ${version} }\n`
  const line = `export const chunk_${version} = "${'x'.repeat(80)}";\n`
  const repeats = Math.max(1, Math.ceil(Math.max(0, bodyChars - header.length) / line.length))
  return `${header}${line.repeat(repeats)}`
}

function makeAssistantAnalysis(turn: number, filePath: string): string {
  const intro = `Analysis for turn ${turn} on ${filePath}: verifying invariants, token ceilings, and error recovery.\n`
  const note = `Note ${turn}: ensuring KV-cache prefix alignment and preserving structured anchors across compaction cycles. `
  return `${intro}${note.repeat(24)}`
}

describe('1M-window token ceilings and emotional/technical anchor integrity', () => {
  it('validates positive-integer ceilings, enforces per-model precedence, clamps progressiveMaskTokens, and preserves TargetPressureConfigError', () => {
    const invalidConfigs: Array<[unknown, RegExp]> = [
      [{ maxThresholdTokens: 0 }, /maxThresholdTokens .* positive integer/],
      [{ maxThresholdTokens: -10 }, /maxThresholdTokens .* positive integer/],
      [{ maxThresholdTokens: 1.5 }, /maxThresholdTokens .* positive integer/],
      [{ maxProgressiveMaskTokens: 0 }, /maxProgressiveMaskTokens .* positive integer/],
      [{ maxRetainTokens: 0 }, /maxRetainTokens .* positive integer/],
      [{ modelPolicies: [{ provider: PROVIDER, model: MODEL, maxThresholdTokens: 0 }] }, /modelPolicies\[0\]\.maxThresholdTokens/],
      [
        { modelPolicies: [{ provider: PROVIDER, model: MODEL, maxProgressiveMaskTokens: -1 }] },
        /modelPolicies\[0\]\.maxProgressiveMaskTokens/,
      ],
      [{ modelPolicies: [{ provider: PROVIDER, model: MODEL, maxRetainTokens: 0.25 }] }, /modelPolicies\[0\]\.maxRetainTokens/],
    ]
    for (const [cfg, pattern] of invalidConfigs) {
      expect(() => resolveConfig(cfg as BasicCompactionConfig)).toThrow(pattern)
    }

    // Schemastery normalization accepts the three ceiling fields at both top-level and modelPolicies.
    const normalized = BasicCompactionEngine.Config({
      maxThresholdTokens: 90_000,
      maxProgressiveMaskTokens: 45_000,
      maxRetainTokens: 12_000,
      modelPolicies: [{
        provider: PROVIDER,
        model: MODEL,
        thresholdRatio: 0.35,
        progressiveMaskRatio: 0.16,
        headroomTokens: 32_768,
        retainRatio: 0.1,
        maxTokens: 16_384,
        maxThresholdTokens: 96_000,
        maxProgressiveMaskTokens: 48_000,
        maxRetainTokens: 16_384,
      }],
    })
    const resolved = resolveConfig(normalized)
    const policy = resolveTargetPolicy(resolved, { provider: PROVIDER, model: MODEL })
    const spec = resolveCompactSpec(policy, 1_000_000, 16_384)
    expect(spec.thresholdTokens).toBe(96_000)
    expect(spec.progressiveMaskTokens).toBe(48_000)
    expect(spec.retainTokens).toBe(16_384)

    // progressiveMaskTokens is clamped strictly below thresholdTokens even if maxProgressiveMaskTokens >= maxThresholdTokens.
    const clampedPolicy = resolveTargetPolicy(resolveConfig({
      maxThresholdTokens: 20_000,
      maxProgressiveMaskTokens: 50_000,
      maxRetainTokens: 4_000,
      headroomTokens: 0,
      maxTokens: 1024,
    }), { provider: PROVIDER, model: MODEL })
    const clampedSpec = resolveCompactSpec(clampedPolicy, 1_000_000, 0)
    expect(clampedSpec.thresholdTokens).toBe(20_000)
    expect(clampedSpec.progressiveMaskTokens).toBe(19_999)

    // TargetPressureConfigError still triggers when retainTokens >= thresholdTokens after ceiling clamping.
    const conflictingPolicy = resolveTargetPolicy(resolveConfig({
      maxThresholdTokens: 16_000,
      maxRetainTokens: 16_000,
      headroomTokens: 0,
      maxTokens: 1024,
    }), { provider: PROVIDER, model: MODEL })
    expect(() => resolveCompactSpec(conflictingPolicy, 1_000_000, 0)).toThrow(TargetPressureConfigError)
  })

  it('extracts and formats technical symbols, blockers, and user emotional/relational continuity without bloating empty checkpoints', () => {
    const messages: readonly Message[] = [
      createUserMessage({
        content: [{
          type: 'text',
          text: [
            '叫我阿哲就好，我今天连续加班有点累了，压力好大。',
            'Constraint: must preserve `resolveCompactSpec` and `BasicCompactionEngine` behavior in packages/compaction/compaction-basic/src/config.ts.',
            '说好了，等这轮测试全部通过后我们一起庆祝一下！',
          ].join('\n'),
        }],
        source: { kind: 'user' },
      }),
      createMessage({
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: [
              'Decision: cap 1M-window triggers via `maxThresholdTokens` and `maxProgressiveMaskTokens`.',
              'Promise: once CI is green, we will celebrate together as agreed.',
              'Next step: fix TS2375 in packages/compaction/compaction-basic/src/index.ts',
            ].join('\n'),
          },
          {
            type: 'tool-call',
            id: ToolCallId('edit-cfg'),
            name: 'edit_file',
            arguments: JSON.stringify({ filePath: 'packages/compaction/compaction-basic/src/config.ts' }),
          },
        ],
        source: { kind: 'model', provider: PROVIDER, model: MODEL },
      }),
      createToolResultMessage({
        callId: ToolCallId('edit-cfg'),
        content: [{ type: 'text', text: 'Updated packages/compaction/compaction-basic/src/config.ts' }],
        isError: false,
      }),
    ]

    const anchors = extractStructuredAnchors(messages)
    expect(anchors.symbolsAndIdentifiers).toEqual(
      expect.arrayContaining(['resolveCompactSpec', 'BasicCompactionEngine', 'maxThresholdTokens', 'maxProgressiveMaskTokens']),
    )
    expect(anchors.emotionalAndRelationalAnchors?.some(a => a.includes('阿哲'))).toBe(true)
    expect(anchors.emotionalAndRelationalAnchors?.some(a => a.includes('一起庆祝'))).toBe(true)
    expect(anchors.nextSteps?.some(n => n.includes('TS2375'))).toBe(true)

    const formatted = formatStructuredAnchors(anchors)
    expect(formatted).toContain('Key symbols/identifiers:')
    expect(formatted).toContain('User preferences, emotional & relational continuity:')
    expect(formatted).toContain('Open blockers & next steps:')

    const checkpointRoundTrip = createUserMessage({
      content: [{ type: 'text', text: `<compacted-summary>\n${buildAnchoredSummary(anchors)}\n</compacted-summary>` }],
      source: compactCheckpointSource(CompactionId('cp-emotional-roundtrip')),
    })
    const roundTripped = extractStructuredAnchors([checkpointRoundTrip])
    expect(roundTripped.emotionalAndRelationalAnchors?.some(a => a.includes('阿哲'))).toBe(true)
    expect(roundTripped.symbolsAndIdentifiers).toContain('resolveCompactSpec')
  })

  it('triggers <100k on 1M qwen-plus policy, achieves 88%-92%+ Layer-1+Layer-2 compression, preserves KV prefix & zero anchor drift over 80 turns', async () => {
    const { ctx, adapter } = createRuntime(1_000_000)
    const engine = new AnchorCapturingEngine(ctx, {
      auto: false,
      preCompactRatio: 0.72,
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.72,
        minSpanTokens: 6144,
        minToolCalls: 4,
        retainRecentSubtasks: 2,
      },
      modelPolicies: [
        {
          provider: PROVIDER,
          model: MODEL,
          thresholdRatio: 0.35,
          progressiveMaskRatio: 0.16,
          headroomTokens: 32_768,
          retainRatio: 0.1,
          maxTokens: 16_384,
          maxProgressiveMaskTokens: 48_000,
          maxThresholdTokens: 96_000,
          maxRetainTokens: 16_384,
        },
      ],
    })

    const compactedSession = Session.create(SessionId('r1-long-horizon-compacted'))
    const baselineSession = Session.create(SessionId('r1-long-horizon-uncompacted'))
    const agent = mockAgent(compactedSession)

    const systemPromptText = 'You are an AI assistant powered by qwen-plus in Avenlo.'
    const appendToBoth = (
      fn: (session: Session) => void,
    ): void => {
      fn(compactedSession)
      fn(baselineSession)
    }

    let firstLayer1MaskTurn = 0
    let firstCompactionBeforeTokens = 0
    let peakSurfaceTokens = 0
    let compactionEvents = 0

    const totalTurns = 80
    for (let turn = 1; turn <= totalTurns; turn += 1) {
      appendToBoth((session) => {
        session.append('turn/start', { turn })
        if (turn === 1) {
          session.append('system/message', {
            turn,
            step: 1,
            message: createSystemMessage(systemPromptText),
          }, { surfaceOp: 'append' })
          session.append('request/header', {
            header: { config: { provider: PROVIDER, model: MODEL, maxTokens: 16_384 } },
            reason: 'initial',
          })
        }
      })

      let userText = `Turn ${turn}: inspect module packages/compaction/compaction-basic/src/module-${turn % 8}.ts`
      if (turn === 1) {
        userText = [
          '叫我阿哲，我今天要赶一个上线窗口有点焦虑和疲惫，希望你回答尽量简洁直击重点。',
          'Constraint: must keep `TargetPressureConfigError` intact and preserve KV prefix stability.',
          '说好了，等这次 1M 上下文压缩重构通过所有检查后我们一起庆祝一下！',
        ].join('\n')
      } else if (turn === 25) {
        userText = '先休息两分钟喝口水，记得我偏好 TypeScript 严格类型校验，别丢了之前的约定。'
      } else if (turn === 50) {
        userText = 'Decision: cap `thresholdTokens` via `maxThresholdTokens` without touching `packages/core/`.'
      } else if (turn === totalTurns) {
        userText = '现在总结当前进展，准备跑最后一轮验证。'
      }

      appendToBoth((session) => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: userText }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      })

      // Real agent/pre-step compaction check inside the open turn (before step/start).
      const preTokens = ctx.tokenMeter.measure(compactedSession).totalTokens
      if (preTokens > peakSurfaceTokens) peakSurfaceTokens = preTokens

      const genBefore = compactedSession.surface.replaceGeneration
      const compacted = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
      const postTokens = ctx.tokenMeter.measure(compactedSession).totalTokens
      if (postTokens > peakSurfaceTokens) peakSurfaceTokens = postTokens

      if (compacted === null && compactedSession.surface.replaceGeneration > genBefore && firstLayer1MaskTurn === 0) {
        firstLayer1MaskTurn = turn
      }
      if (compacted !== null) {
        compactionEvents += 1
        if (firstCompactionBeforeTokens === 0) {
          firstCompactionBeforeTokens = preTokens
        }
      }

      // Realistic tool-call cadence: reads, stale reads after edits, duplicate config reads,
      // failing->passing tests, and spill outputs.
      const callId = ToolCallId(`call-${turn}`)
      const targetModule = `packages/compaction/compaction-basic/src/module-${turn % 8}.ts`
      let toolName = 'read_file'
      let toolArgs = JSON.stringify({ path: targetModule })
      let toolOutput = makeCodePayload(targetModule, turn, 4_800)
      let isError = false

      if (turn === 10) {
        toolName = 'edit_file'
        toolArgs = JSON.stringify({ filePath: 'packages/compaction/compaction-basic/src/config.ts' })
        toolOutput = 'Edited packages/compaction/compaction-basic/src/config.ts cleanly.'
      } else if (turn === 12) {
        toolName = 'run_command'
        toolArgs = JSON.stringify({ command: 'vitest run packages/compaction/compaction-basic/tests/old-suite.spec.ts' })
        toolOutput = 'FAIL packages/compaction/compaction-basic/tests/old-suite.spec.ts\nAssertionError: stale threshold'
        isError = true
      } else if (turn === 14) {
        toolName = 'run_command'
        toolArgs = JSON.stringify({ command: 'vitest run packages/compaction/compaction-basic/tests/old-suite.spec.ts' })
        toolOutput = 'PASS packages/compaction/compaction-basic/tests/old-suite.spec.ts (all tests passed)'
      } else if (turn % 15 === 0) {
        toolName = 'read_file'
        toolArgs = JSON.stringify({ path: 'packages/compaction/compaction-basic/src/types.ts' })
        toolOutput = makeCodePayload('packages/compaction/compaction-basic/src/types.ts', 1, 4_200)
      } else if (turn === 42) {
        toolName = 'run_command'
        toolArgs = JSON.stringify({ command: 'pnpm run typecheck' })
        toolOutput = [
          'packages/compaction/compaction-basic/src/index.ts(188,3): error TS2375: unresolved strict optional property',
          'Full formatted result stored at: /tmp/typecheck-spill-42.log',
        ].join('\n')
        isError = true
      } else if (turn % 10 === 7) {
        toolName = 'grep'
        toolArgs = JSON.stringify({ pattern: 'resolveCompactSpec', path: 'packages/compaction' })
        toolOutput = makeCodePayload('packages/compaction/compaction-basic/src/config.ts', turn, 10_500)
      }

      const assistantAnalysis = makeAssistantAnalysis(turn, targetModule)
      appendToBoth((session) => {
        session.append('step/start', { turn, step: 1 })
        session.append('assistant/message', {
          turn,
          step: 1,
          stream: [],
          message: createMessage({
            role: 'assistant',
            content: [
              { type: 'text', text: assistantAnalysis },
              { type: 'tool-call', id: callId, name: toolName, arguments: toolArgs },
            ],
            source: { kind: 'model', provider: PROVIDER, model: MODEL },
          }),
        }, { surfaceOp: 'append' })
        session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: toolArgs })
        session.append('tool/result', {
          turn,
          step: 1,
          message: createToolResultMessage({
            callId,
            content: [{ type: 'text', text: toolOutput }],
            isError,
          }),
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step: 1 })
        session.append('turn/end', { turn, reason: { kind: 'completed' } })
      })
    }

    // Final pre-step check on Turn 81 to measure settled surface after all 80 turns.
    appendToBoth((session) => {
      session.append('turn/start', { turn: totalTurns + 1 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '准备输出最终结论。' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    })
    const finalPreTokens = ctx.tokenMeter.measure(compactedSession).totalTokens
    if (finalPreTokens > peakSurfaceTokens) peakSurfaceTokens = finalPreTokens
    const finalCompact = await engine.compactIfNeeded(agent, 'pressure', SIGNAL)
    if (finalCompact !== null) {
      compactionEvents += 1
      if (firstCompactionBeforeTokens === 0) {
        firstCompactionBeforeTokens = finalPreTokens
      }
    }

    const rawBaselineTokens = ctx.tokenMeter.measure(baselineSession).totalTokens
    const finalCompactedTokens = ctx.tokenMeter.measure(compactedSession).totalTokens
    const savingsRatio = (rawBaselineTokens - finalCompactedTokens) / rawBaselineTokens

    // 1. Raw trajectory stays below the old broken 350k ratio threshold,
    //    proving the new ceilings trigger Layer-1 and Layer-2 reliably <100k on 1M models.
    expect(rawBaselineTokens).toBeGreaterThan(100_000)
    expect(firstLayer1MaskTurn).toBeGreaterThan(0)
    expect(compactionEvents).toBeGreaterThanOrEqual(1)
    expect(firstCompactionBeforeTokens).toBeGreaterThan(0)
    expect(firstCompactionBeforeTokens).toBeLessThan(100_000)
    expect(peakSurfaceTokens).toBeLessThan(100_000)

    // 2. Combined Layer-1 + Layer-2 compression achieves ~88%–92%+ savings.
    expect(savingsRatio).toBeGreaterThanOrEqual(0.88)
    expect(finalCompactedTokens).toBeLessThan(20_000)

    // 3. KV-prefix stability: system message remains pinned at index 0 and summarizer calls replay exact prefixes.
    expect(engine.replayedPrefixMatches.length).toBeGreaterThanOrEqual(1)
    expect(engine.replayedPrefixMatches.every(Boolean)).toBe(true)
    const finalMessages = compactedSession.deriveMessages()
    expect(finalMessages[0]?.role).toBe('system')
    expect(finalMessages[0]?.content[0]).toEqual({ type: 'text', text: systemPromptText })
    for (const req of adapter.requests) {
      expect(req.messages[0]).toEqual(finalMessages[0])
    }

    // 4. Zero anchor drift across technical + emotional/preference continuity.
    const serializedFinal = finalMessages
      .flatMap(msg => msg.content)
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('\n')
    expect(serializedFinal).toContain('packages/compaction/compaction-basic/src/config.ts')
    expect(serializedFinal).toContain('resolveCompactSpec')
    expect(serializedFinal).toContain('TargetPressureConfigError')
    expect(serializedFinal).toContain('error TS2375')
    expect(serializedFinal).toContain('/tmp/typecheck-spill-42.log')
    expect(serializedFinal).not.toContain('FAIL packages/compaction/compaction-basic/tests/old-suite.spec.ts')
    expect(serializedFinal).toContain('阿哲')
    expect(serializedFinal).toContain('一起庆祝')
  })
})
