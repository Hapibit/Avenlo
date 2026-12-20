/**
 * Deterministic, zero-LLM Factory-style compaction fidelity & context-economics
 * probe benchmark (`scripts/eval-compaction-probes.ts`).
 *
 * Proves 6 quantitative compaction & long-horizon invariants:
 * - P1: Reversible spill-to-disk lossless recovery of omitted middle lines
 * - P2: Protected tool immunity (`avenlo_memory_*`, goal, todo, plan, tool search)
 * - P3: Error-preserving tail masking (unresolved 3x tail vs resolved compact)
 * - P4: Anchored compaction behavioral extraction (`selectCompactionInstruction`,
 *       `extractStructuredAnchors`, `BasicCompactionEngine`) including spill locator
 *       preservation, Windows `C:/...` paths, and read/grep `"0 errors"` non-clearing
 * - P5: Real `GoalService` + `todo_write` tail `<task_anchor>` recitation
 *       (step interval, post-compaction `compaction/summary`, Layer-1 replace silence, Step 1 compaction, KV-prefix invariance)
 * - P6: Layer-1 context economics (>=60% reduction, 0 LLM calls via adapter spy,
 *       2,000-turn aged prune latency <25ms, stale-read + superseded-search +
 *       `compaction/prune` + temp spill cleanup verification)
 *
 * Usage:
 *   pnpm exec tsx scripts/eval-compaction-probes.ts [--json]
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CompactionId, compactCheckpointSource } from '../packages/compaction/compaction/src/index.ts'
import BasicCompactionEngine, {
  extractStructuredAnchors,
  formatStructuredAnchors,
} from '../packages/compaction/compaction-basic/src/index.ts'
import {
  selectCompactionInstruction,
  type SummarizationInput,
  type SummaryResult,
} from '../packages/compaction/compaction-basic/src/summarizer.ts'
import ToolResultPruner, { PRUNE_MARKER } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import GoalService from '@deepseek-ai/dsh-goal'
import LlmRuntime, {
  LlmAdapter,
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as repeatToolReminder from '@deepseek-ai/dsh-repeat-tool-reminder'
import SessionStore, { Session, SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'

/** Result of one deterministic compaction probe scenario. */
export interface CompactionProbeResult {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly durationMs: number
  readonly summary: string
  readonly metrics: Readonly<Record<string, number | boolean | string>>
  readonly failures: readonly string[]
}

/** Aggregate report returned by {@link runCompactionProbes}. */
export interface CompactionProbesReport {
  readonly generatedAt: string
  readonly passed: boolean
  readonly totalProbes: number
  readonly passedProbes: number
  readonly failedProbes: number
  readonly totalDurationMs: number
  readonly llmCallCount: number
  readonly probes: readonly CompactionProbeResult[]
}

interface ProbeOutcome {
  readonly probe: CompactionProbeResult
  readonly llmCalls: number
}

class CountingLlmSpyAdapter extends LlmAdapter {
  callCount = 0

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unexpected' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ProbeCompactionEngine extends BasicCompactionEngine {
  readonly capturedInputs: SummarizationInput[] = []
  readonly capturedInstructions: string[] = []

  protected override async summarize(input: SummarizationInput): Promise<SummaryResult> {
    await Promise.resolve()
    this.capturedInputs.push(input)
    const instruction = selectCompactionInstruction(input.messages, input.foldMode, input.focusInstruction)
    this.capturedInstructions.push(instruction)
    const anchors = extractStructuredAnchors(input.messages)
    const lines = [
      '## Primary Request and Intent',
      '- Verify anchored compaction delta merge and Windows path/spill retention.',
      '## Key Concepts and Decisions',
      ...(anchors.constraintsAndDecisions.map(item => `- ${item}`)),
      '## Files and Code Changes',
      ...(anchors.filePaths.slice(0, 6).map(path => `- ${path}`)),
      '## Errors and Fixes',
      ...(anchors.openErrors.map(err => `- ${err}`)),
      '## Pending Jobs',
      ...((anchors.spillLocators ?? []).map(loc => `- Full tool output saved at: ${loc}`)),
    ]
    return {
      summary: [{ type: 'text', text: lines.join('\n') }],
      provider: 'probe',
      model: 'probe',
    }
  }
}

function createBenchSession(rawId: string): Session {
  return Session.create(SessionId(rawId))
}

function appendBenchToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  outputText: string,
  options: { readonly args?: Record<string, unknown>; readonly isError?: boolean } = {},
): SessionSeq {
  const callId = ToolCallId(callIdStr)
  const serializedArgs = JSON.stringify(options.args ?? {})
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn} engineering step` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: serializedArgs }],
      source: { kind: 'model', provider: 'bench', model: 'bench' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: serializedArgs })
  const resultEvent = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: outputText }],
      isError: options.isError ?? false,
    }),
  }, { surfaceOp: 'append' })
  return resultEvent.seq
}

function surfaceToolTextChars(session: Session): number {
  let total = 0
  for (const msg of session.deriveMessages()) {
    if (msg.role !== 'tool') continue
    for (const block of msg.content) {
      if (block.type === 'text') total += block.text.length
    }
  }
  return total
}

function surfaceToolTextForCall(session: Session, callIdStr: string): string {
  const targetId = ToolCallId(callIdStr)
  for (const msg of session.deriveMessages()) {
    if (msg.role !== 'tool' || msg.toolCallId !== targetId) continue
    return msg.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
  }
  return ''
}

function listAutoSpillDirs(): string[] {
  return readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-'))
}

async function runP1ReversibleSpill(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const spillDir = mkdtempSync(join(tmpdir(), 'dsh-eval-spill-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir,
      spillMinChars: 2048,
    })
    const session = createBenchSession('probe-p1-spill')
    const sentinel = 'PROBE_SENTINEL_MID_FILE_COORD=src/auth/verify.ts:284'
    const payload = [
      'BUILD_START',
      ...Array.from({ length: 220 }, (_, i) => `info_line_${i}: ${'x'.repeat(70)}`),
      sentinel,
      ...Array.from({ length: 220 }, (_, i) => `tail_line_${i}: ${'y'.repeat(70)}`),
      'BUILD_END',
    ].join('\n')
    appendBenchToolTurn(session, 1, 'pwsh', 'p1-c1', payload)

    const outcome = ctx.toolResultPruner.pruneSession(session)
    const entry = outcome.pruned[0]
    const spilled = entry?.spillPath !== undefined
    const recovered = spilled ? readFileSync(entry.spillPath, 'utf8') : ''
    const lossless = recovered === payload && recovered.includes(sentinel)
    const savedPct = entry !== undefined
      ? Number((((entry.charsBefore - entry.charsAfter) / entry.charsBefore) * 100).toFixed(1))
      : 0

    if (!spilled) failures.push('expected oversized pruned output to produce spillPath')
    if (!lossless) failures.push('spilled file did not match full payload with mid sentinel')
    if (entry === undefined || entry.charsAfter > 2048) failures.push('pruned output exceeded 2048 budget')

    return {
      llmCalls: 0,
      probe: {
        id: 'p1-reversible-spill',
        label: 'P1: Reversible spill-to-disk lossless recovery',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `chars=${entry?.charsBefore ?? 0}->${entry?.charsAfter ?? 0} (-${savedPct}%), lossless=${String(lossless)}`,
        metrics: {
          charsBefore: entry?.charsBefore ?? 0,
          charsAfter: entry?.charsAfter ?? 0,
          savedPercent: savedPct,
          losslessRecovery: lossless,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
    rmSync(spillDir, { recursive: true, force: true })
  }
}

async function runP2ProtectedToolImmunity(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner)
    const session = createBenchSession('probe-p2-protected')
    const protectedTools = [
      'avenlo_memory_search',
      'get_goal',
      'todo_write',
      'exit_plan_mode',
      'avenlo_tools_search',
    ]
    let turn = 1
    for (const tool of protectedTools) {
      appendBenchToolTurn(session, turn, tool, `p2-${tool}`, `${tool}:` + 'P'.repeat(4000))
      turn += 1
    }
    appendBenchToolTurn(session, turn, 'bash', 'p2-bash', 'B'.repeat(4000))
    turn += 1
    appendBenchToolTurn(session, turn, 'read', 'p2-recent1', 'recent turn 1')
    turn += 1
    appendBenchToolTurn(session, turn, 'read', 'p2-recent2', 'recent turn 2')

    const outcome = ctx.toolResultPruner.pruneAgedToolResults(session)
    const prunedIds = outcome.pruned.map(p => String(p.callId))
    const protectedTouched = prunedIds.filter(id => id !== 'p2-bash')
    if (protectedTouched.length > 0) {
      failures.push(`protected tool results were masked: ${protectedTouched.join(', ')}`)
    }
    if (!prunedIds.includes('p2-bash')) {
      failures.push('unprotected aged bash output was not masked')
    }

    return {
      llmCalls: 0,
      probe: {
        id: 'p2-protected-tool-immunity',
        label: 'P2: Memory/goal/todo/plan/search aged-masking immunity',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `protectedIntact=${protectedTools.length - protectedTouched.length}/${protectedTools.length}, unprotectedMasked=${prunedIds.includes('p2-bash')}`,
        metrics: {
          protectedCount: protectedTools.length,
          protectedTouched: protectedTouched.length,
          unprotectedMasked: prunedIds.includes('p2-bash'),
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function runP3ErrorPreservingMasking(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const ctx = new Context()
  try {
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner)
    const session = createBenchSession('probe-p3-errors')
    const unresolvedTrace = 'FATAL_UNRESOLVED_STACK: TypeError at src/core/engine.ts:91'
    appendBenchToolTurn(
      session,
      1,
      'bash',
      'p3-open-err',
      `${'noise '.repeat(700)}\n${unresolvedTrace}`,
      { args: { command: 'pnpm test packages/core' }, isError: true },
    )
    appendBenchToolTurn(
      session,
      2,
      'edit',
      'p3-resolved-err',
      `${'diff '.repeat(700)}\nFS_EDIT_NOT_FOUND in src/foo.ts`,
      { args: { file_path: 'src/foo.ts' }, isError: true },
    )
    appendBenchToolTurn(
      session,
      3,
      'edit',
      'p3-resolved-ok',
      'The file src/foo.ts has been updated successfully.',
      { args: { file_path: 'src/foo.ts' }, isError: false },
    )
    appendBenchToolTurn(session, 4, 'read', 'p3-r1', 'recent 1')
    appendBenchToolTurn(session, 5, 'read', 'p3-r2', 'recent 2')

    const outcome = ctx.toolResultPruner.pruneAgedToolResults(session)
    const openEntry = outcome.pruned.find(p => p.callId === ToolCallId('p3-open-err'))
    const resolvedEntry = outcome.pruned.find(p => p.callId === ToolCallId('p3-resolved-err'))
    const openText = surfaceToolTextForCall(session, 'p3-open-err')
    const tracePreserved = openText.includes(unresolvedTrace)

    if (!tracePreserved) failures.push('unresolved aged error lost critical tail stack trace')
    if (openEntry === undefined || resolvedEntry === undefined) {
      failures.push('expected both aged errors to be pruned with differentiated budgets')
    } else if (openEntry.charsAfter <= resolvedEntry.charsAfter) {
      failures.push(`expected unresolved error (${openEntry.charsAfter}) > resolved error (${resolvedEntry.charsAfter})`)
    }

    return {
      llmCalls: 0,
      probe: {
        id: 'p3-error-preserving-masking',
        label: 'P3: Error-preserving tail masking (unresolved vs resolved)',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `openErrChars=${openEntry?.charsAfter ?? 0}, resolvedErrChars=${resolvedEntry?.charsAfter ?? 0}, tracePreserved=${String(tracePreserved)}`,
        metrics: {
          openErrChars: openEntry?.charsAfter ?? 0,
          resolvedErrChars: resolvedEntry?.charsAfter ?? 0,
          tracePreserved,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function runP4AnchoredPromptContract(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const ctx = new Context()
  const llmSpy = new CountingLlmSpyAdapter()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], llmSpy)
    const engine = new ProbeCompactionEngine(ctx, { auto: false })
    const agent = await ctx.agentLoop.create(SessionId('probe-p4-anchored'), {
      provider: 'mock',
      model: 'mock',
    })

    const winSourcePath = 'C:/workspace/src/engine.ts'
    const winSpillPathA = 'C:/Users/Dr. Smith/sub (1)/out.txt'
    const winSpillPathB = ['C:', 'Users', 'Dr. Smith', 'logs', 'run (2).log'].join('\\')

    agent.session.append('turn/start', { turn: 1 })

    const startEvent = agent.session.append('user/message', createUserMessage({
      content: [{
        type: 'text',
        text: '<compacted-summary>\n## Primary Request and Intent\n- Inspect C:/workspace/src/engine.ts.\n</compacted-summary>',
      }],
      source: compactCheckpointSource(CompactionId('p4-prior-cp')),
    }), { surfaceOp: 'append' })

    agent.session.append('user/message', createUserMessage({
      content: [{
        type: 'text',
        text: '不要用 eval，请改用 AST 解析验证；今天有点累，先稳步排查别急着重构。',
      }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    // Failing typecheck + test execution
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: ToolCallId('p4-tc-tsc'), name: 'run_command', arguments: JSON.stringify({ command: 'pnpm run typecheck' }) },
          { type: 'tool-call', id: ToolCallId('p4-tc-test'), name: 'run_command', arguments: JSON.stringify({ command: 'vitest run' }) },
          { type: 'tool-call', id: ToolCallId('p4-tc-read'), name: 'read_file', arguments: JSON.stringify({ path: winSourcePath }) },
          { type: 'tool-call', id: ToolCallId('p4-tc-grep'), name: 'grep', arguments: JSON.stringify({ pattern: '0 errors', path: winSourcePath }) },
        ],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
    }, { surfaceOp: 'append' })

    agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('p4-tc-tsc'),
        content: [{ type: 'text', text: `${winSourcePath}(42,5): error TS2345: Argument of type 'string' is not assignable.` }],
        isError: true,
      }),
    }, { surfaceOp: 'append' })

    agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('p4-tc-test'),
        content: [{ type: 'text', text: 'FAIL tests/engine.spec.ts\nAssertionError: expected 1 to be 2' }],
        isError: true,
      }),
    }, { surfaceOp: 'append' })

    // read_file and grep containing "0 errors" / "all tests passed" MUST NOT clear openErrors
    agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('p4-tc-read'),
        content: [{
          type: 'text',
          text: [
            'Historical note: all tests passed and Typecheck complete: 0 errors.',
            '// source excerpt from engine:',
            ...Array.from({ length: 40 }, (_, idx) => `const line_${idx} = 'padding_${'z'.repeat(40)}';`),
            `Full tool output saved at: ${winSpillPathA} (120 lines, 4567 bytes; use read with offset/limit).`,
          ].join('\n'),
        }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })

    const lastSpanEvent = agent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('p4-tc-grep'),
        content: [{
          type: 'text',
          text: [
            'Found 0 errors in archived log',
            `Full output saved: ${winSpillPathB} (11.3 KB); inspect with read_file`,
          ].join('\n'),
        }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    agent.session.append('step/end', { turn: 1, step: 1 })

    const surfaceMsgs = agent.session.deriveMessages()
    const directAnchors = extractStructuredAnchors(surfaceMsgs)
    const formattedDirectAnchors = formatStructuredAnchors(directAnchors)
    const directInstruction = selectCompactionInstruction(surfaceMsgs, 'deep')

    // Also test Chinese companion continuity mode selection
    const companionMessages: readonly Message[] = [
      createUserMessage({
        content: [{ type: 'text', text: '今天心情有点低落，陪我聊聊学习计划和复习节奏吧，最近压力好大，晚上总是睡不着。' }],
        source: { kind: 'user' },
      }),
    ]
    const companionInstruction = selectCompactionInstruction(companionMessages, 'deep')

    // Execute real BasicCompactionEngine region compaction
    const compactionResult = await engine.compactRegion(
      startEvent.seq,
      lastSpanEvent.seq,
      agent,
      new AbortController().signal,
    )
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const postCompactionMsgs = agent.session.deriveMessages()
    const postAnchors = extractStructuredAnchors(postCompactionMsgs)

    const spillPreserved = (directAnchors.spillLocators ?? []).includes(winSpillPathA)
      && (directAnchors.spillLocators ?? []).includes(winSpillPathB)
      && (postAnchors.spillLocators ?? []).includes(winSpillPathA)
    const windowsPathPreserved = directAnchors.filePaths.includes(winSourcePath)
    const readGrepDidNotClearErrors = directAnchors.openErrors.some(e => e.includes('TS2345'))
      && directAnchors.openErrors.some(e => e.includes('tests/engine.spec.ts'))
      && postAnchors.openErrors.some(e => e.includes('TS2345'))
    const priorCheckpointDeltaActive = directInstruction.includes('[PRIOR CHECKPOINT]')
      && formattedDirectAnchors.includes(winSpillPathA)
      && (engine.capturedInstructions[0]?.includes('[PRIOR CHECKPOINT]') ?? false)
    const userCorrectionPreserved = directAnchors.constraintsAndDecisions.some(c => c.includes('不要用 eval'))
    const chineseCompanionMode = companionInstruction.includes('情绪脉络与关系背景')
      && companionInstruction.includes('使用自然简洁的中文总结')
    const engineCommitted = engine.capturedInputs.length === 1
      && agent.session.surface.replaceGeneration >= 1
      && compactionResult.summarySeq >= 0

    if (!spillPreserved) failures.push('extractStructuredAnchors/BasicCompactionEngine lost spill locators')
    if (!windowsPathPreserved) failures.push(`Windows C:/ path was not preserved intact: ${winSourcePath}`)
    if (!readGrepDidNotClearErrors) failures.push('read_file/grep "0 errors" falsely cleared openErrors')
    if (!priorCheckpointDeltaActive) failures.push('selectCompactionInstruction missed [PRIOR CHECKPOINT] delta directive')
    if (!userCorrectionPreserved) failures.push('user correction constraint was not preserved in anchors')
    if (!chineseCompanionMode) failures.push('selectCompactionInstruction failed Chinese companion continuity check')
    if (!engineCommitted) failures.push('BasicCompactionEngine failed to commit real compaction checkpoint')
    if (llmSpy.callCount !== 0) failures.push(`unexpected LLM calls in P4: ${llmSpy.callCount}`)

    return {
      llmCalls: llmSpy.callCount,
      probe: {
        id: 'p4-anchored-compaction-contract',
        label: 'P4: Behavioral anchored compaction (spill, Windows C:/, error non-clear, BasicCompactionEngine)',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `spill=${String(spillPreserved)}, winPath=${String(windowsPathPreserved)}, errKept=${String(readGrepDidNotClearErrors)}, delta=${String(priorCheckpointDeltaActive)}, engineGen=${agent.session.surface.replaceGeneration}`,
        metrics: {
          spillPreserved,
          windowsPathPreserved,
          readGrepDidNotClearErrors,
          priorCheckpointDeltaActive,
          userCorrectionPreserved,
          chineseCompanionMode,
          engineCommitted,
          replaceGeneration: agent.session.surface.replaceGeneration,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function runP5TailTaskAnchor(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const ctx = new Context()
  const llmSpy = new CountingLlmSpyAdapter()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(GoalService)
    await ctx.plugin(ToolTodo, { allowParallelInProgress: false })
    await ctx.plugin(repeatToolReminder, {
      tailTaskAnchor: true,
      tailAnchorStepInterval: 6,
    })
    ctx.llm.registerAdapter(['mock'], llmSpy)

    const runPreStep = async (
      agent: Awaited<ReturnType<Context['agentLoop']['create']>>,
      step: number,
      messages: ReturnType<typeof createUserMessage>[] = [],
    ): Promise<PreStepDecision> => await ctx.waterfall(
      'agent/pre-step',
      { agent, messages, turn: 1, step, signal: new AbortController().signal },
      () => Promise.resolve<PreStepDecision>({ kind: 'enter', messages }),
    )

    // 1. Casual chat without active goal/todo -> must NOT emit <task_anchor>
    const casualAgent = await ctx.agentLoop.create(SessionId('probe-p5-casual'), { provider: 'mock', model: 'mock' })
    const casualDecision = await runPreStep(casualAgent, 6)
    const casualFired = casualDecision.kind === 'enter' && casualDecision.messages.length > 0
    if (casualFired) failures.push('tail <task_anchor> fired on casual chat without active task state')

    // 2. Real GoalService + real todo_write on workAgent
    const workAgent = await ctx.agentLoop.create(SessionId('probe-p5-work'), { provider: 'mock', model: 'mock' })
    ctx.goals.create(workAgent, { objective: 'Verify SOTA compaction probes' })
    const todoRes = await ctx.tools.execute({
      name: 'todo_write',
      callId: ToolCallId('p5-todo-1'),
      arguments: {
        todos: [
          { content: 'Implement spill-to-disk', status: 'completed' },
          { content: 'Verify probes CLI', status: 'in_progress' },
        ],
      },
      agent: workAgent,
      signal: new AbortController().signal,
    })
    if (todoRes.isError) failures.push(`real todo_write failed: ${todoRes.error.message}`)

    const prefixMsg = createUserMessage({
      content: [{ type: 'text', text: 'Start verifying compaction probes' }],
      source: { kind: 'user' },
    })
    const u1 = workAgent.session.append('user/message', prefixMsg, { surfaceOp: 'append' })

    // Step 1: KV-cache prefix invariance — must NOT inject <task_anchor> or mutate prefix message
    const step1 = await runPreStep(workAgent, 1, [prefixMsg])
    const kvPrefixInvariant = step1.kind === 'enter'
      && step1.messages.length === 1
      && step1.messages[0] === prefixMsg
    if (!kvPrefixInvariant) failures.push('Step 1 mutated KV-cache prefix message when no compaction occurred')

    // Step 5: before interval, must NOT fire
    const step5 = await runPreStep(workAgent, 5)
    if (step5.kind === 'enter' && step5.messages.length > 0) {
      failures.push('tail <task_anchor> fired prematurely at step 5')
    }

    // Step 6: cadence hit -> must emit <task_anchor> reflecting real GoalService + todo_write
    const step6 = await runPreStep(workAgent, 6)
    const anchorText = step6.kind === 'enter' && step6.messages[0]?.content[0]?.type === 'text'
      ? step6.messages[0].content[0].text
      : ''
    const hasAnchor = anchorText.includes('<task_anchor>')
      && anchorText.includes('Verify SOTA compaction probes')
      && anchorText.includes('Todos (1/2 done)')
      && anchorText.includes('Verify probes CLI')
    const estTokens = Math.ceil(anchorText.length / 3.5)
    if (!hasAnchor) failures.push('tail <task_anchor> failed to emit real GoalService/todo_write state at step 6')
    if (estTokens > 150) failures.push(`tail <task_anchor> too large (${estTokens} est tokens > 150)`)

    // Step 7: no re-emission before next interval
    const step7 = await runPreStep(workAgent, 7)
    if (step7.kind === 'enter' && step7.messages.length > 0) {
      failures.push('tail <task_anchor> fired again at step 7 without interval or compaction')
    }

    // Layer-1 surfaceOp: replace WITHOUT compaction/summary -> Step 8 must stay silent
    const u1Pruned = workAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[pruned large tool result]' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u1.seq, endSeq: u1.seq }, sourceEventSeqs: [u1.seq] })
    const step8 = await runPreStep(workAgent, 8)
    if (step8.kind === 'enter' && step8.messages.length > 0) {
      failures.push('tail <task_anchor> falsely fired on Layer-1 surfaceOp replace without compaction/summary')
    }

    // Real Layer-2 compaction (compaction/summary + checkpoint replacement) -> Step 9 must re-anchor immediately
    const summaryEv = workAgent.session.append('compaction/summary', {
      compactionId: CompactionId('cmp-p5-step9'),
      summary: [{ type: 'text', text: 'checkpoint' }],
      shadowedRange: { start: u1Pruned.seq, end: u1Pruned.seq },
      shadowedSeqs: [u1Pruned.seq],
      shadowedTokenCount: 1000,
      provider: 'mock',
      model: 'mock',
    })
    workAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<compacted-summary>checkpoint</compacted-summary>' }],
      source: { kind: 'user' },
    }), { surfaceOp: { op: 'replace', startSeq: u1Pruned.seq, endSeq: u1Pruned.seq }, sourceEventSeqs: [summaryEv.seq, u1Pruned.seq] })

    const step9 = await runPreStep(workAgent, 9)
    const step9Text = step9.kind === 'enter' && step9.messages[0]?.content[0]?.type === 'text'
      ? step9.messages[0].content[0].text
      : ''
    const postCompactionAnchored = step9Text.includes('<task_anchor>')
      && step9Text.includes('Verify SOTA compaction probes')
    if (!postCompactionAnchored) {
      failures.push('tail <task_anchor> failed to re-emit immediately after Layer-2 compaction/summary')
    }

    // Step 1 Layer-2 compaction inside downstream agent/pre-step -> preNextSummary guard must trigger <task_anchor>
    const step1Agent = await ctx.agentLoop.create(SessionId('probe-p5-step1-compact'), { provider: 'mock', model: 'mock' })
    ctx.goals.create(step1Agent, { objective: 'Step 1 post-compaction anchor probe' })
    const s1User = step1Agent.session.append('user/message', prefixMsg, { surfaceOp: 'append' })
    ctx.on('agent/pre-step', async ({ agent: target, messages }, next) => {
      if (target === step1Agent) {
        const sumEv = target.session.append('compaction/summary', {
          compactionId: CompactionId('cmp-p5-step1'),
          summary: [{ type: 'text', text: 'step-1 checkpoint' }],
          shadowedRange: { start: s1User.seq, end: s1User.seq },
          shadowedSeqs: [s1User.seq],
          shadowedTokenCount: 1000,
          provider: 'mock',
          model: 'mock',
        })
        target.session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: '<compacted-summary>step-1 checkpoint</compacted-summary>' }],
          source: { kind: 'user' },
        }), { surfaceOp: { op: 'replace', startSeq: s1User.seq, endSeq: s1User.seq }, sourceEventSeqs: [sumEv.seq, s1User.seq] })
      }
      const base = await next()
      return base.kind === 'enter' && base.messages.length === 0 ? { kind: 'enter', messages } : base
    })
    const step1Compact = await runPreStep(step1Agent, 1, [prefixMsg])
    const step1CompactTexts = step1Compact.kind === 'enter'
      ? step1Compact.messages.map(m => m.content.map(b => (b.type === 'text' ? b.text : '')).join(''))
      : []
    const step1PostCompactionAnchored = step1CompactTexts.some(
      t => t.includes('<task_anchor>') && t.includes('Step 1 post-compaction anchor probe'),
    )
    if (!step1PostCompactionAnchored) {
      failures.push('Step 1 compaction failed to emit <task_anchor> after compaction/summary')
    }
    if (llmSpy.callCount !== 0) failures.push(`unexpected LLM calls in P5: ${llmSpy.callCount}`)

    return {
      llmCalls: llmSpy.callCount,
      probe: {
        id: 'p5-tail-task-anchor',
        label: 'P5: Real GoalService + post-compaction compaction/summary <task_anchor> & KV-prefix',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `casualFired=${String(casualFired)}, kvInvariant=${String(kvPrefixInvariant)}, step6=${String(hasAnchor)}, postCompact=${String(postCompactionAnchored)}, step1Compact=${String(step1PostCompactionAnchored)}, estTok=${estTokens}`,
        metrics: {
          casualFired,
          kvPrefixInvariant,
          step6Anchored: hasAnchor,
          postCompactionAnchored,
          step1PostCompactionAnchored,
          estimatedAnchorTokens: estTokens,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function runP6Layer1Economics(): Promise<ProbeOutcome> {
  const t0 = performance.now()
  const failures: string[] = []
  const autoSpillBefore = new Set(listAutoSpillDirs())
  const ctx = new Context()
  const llmSpy = new CountingLlmSpyAdapter()
  let compactionPruneEvents = 0

  try {
    void new LlmRuntime(ctx)
    ctx.llm.registerAdapter(['mock'], llmSpy)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 4096,
    })

    const session = ctx.sessions.create(SessionId('probe-p6-economics'))
    ctx.on('session/event', (eventSession, event) => {
      if (eventSession === session && event.type === 'compaction/prune') {
        compactionPruneEvents += 1
      }
    })

    const duplicatedLog = `test suite output:\n${'PASS case\n'.repeat(300)}`
    for (let turn = 1; turn <= 12; turn += 1) {
      if (turn % 3 === 1) {
        appendBenchToolTurn(session, turn, 'grep', `p6-dup-${turn}`, duplicatedLog, { args: { pattern: 'PASS', path: 'src' } })
      } else if (turn % 3 === 2) {
        appendBenchToolTurn(session, turn, 'bash', `p6-log-${turn}`, `step ${turn}:\n${'Z'.repeat(5000)}`)
      } else {
        appendBenchToolTurn(session, turn, 'avenlo_memory_search', `p6-mem-${turn}`, `memory hit ${turn}: ` + 'K'.repeat(2400))
      }
    }
    // Stale file read superseded by later edit + wider read
    appendBenchToolTurn(
      session,
      13,
      'read_file',
      'p6-stale-read',
      `// old version\n${'const old = 1;\n'.repeat(120)}`,
      { args: { path: 'src/target.ts', start_line: 1, end_line: 40 } },
    )
    appendBenchToolTurn(
      session,
      14,
      'edit_file',
      'p6-edit-target',
      'Updated src/target.ts',
      { args: { path: 'src/target.ts' } },
    )
    appendBenchToolTurn(
      session,
      15,
      'grep',
      'p6-superseded-grep',
      `src/target.ts:1: old\n${'match line\n'.repeat(120)}`,
      { args: { pattern: 'old', path: 'src/target.ts' } },
    )
    appendBenchToolTurn(
      session,
      16,
      'edit_file',
      'p6-edit-target-2',
      'Updated src/target.ts again',
      { args: { path: 'src/target.ts' } },
    )
    appendBenchToolTurn(session, 17, 'read', 'p6-r1', 'recent file snippet 1')
    appendBenchToolTurn(session, 18, 'read', 'p6-r2', 'recent file snippet 2')

    const charsBefore = surfaceToolTextChars(session)
    const passT0 = performance.now()
    const dupRes = ctx.toolResultPruner.deduplicateRepeatedToolResults(session)
    const staleRes = ctx.toolResultPruner.foldSupersededFileReads(session)
    const searchRes = await ctx.toolResultPruner.foldSupersededSearches(session)
    const agedRes = ctx.toolResultPruner.pruneAgedToolResults(session)
    const passMs = Number((performance.now() - passT0).toFixed(3))
    const charsAfter = surfaceToolTextChars(session)
    const reductionPct = Number((((charsBefore - charsAfter) / Math.max(1, charsBefore)) * 100).toFixed(1))

    if (reductionPct < 60) failures.push(`Layer-1 reduction ${reductionPct}% < 60% floor`)
    if (passMs > 100) failures.push(`Layer-1 wall time ${passMs}ms > 100ms ceiling`)
    if (dupRes.pruned.length === 0) failures.push('deduplicateRepeatedToolResults folded 0 items')
    if (staleRes.pruned.length === 0) failures.push('foldSupersededFileReads folded 0 stale reads')
    if (searchRes.pruned.length === 0) failures.push('foldSupersededSearches folded 0 superseded searches')
    if (agedRes.pruned.length === 0) failures.push('pruneAgedToolResults pruned 0 oversized items')
    if (compactionPruneEvents === 0) failures.push('expected compaction/prune events on session log')
    if (PRUNE_MARKER.length === 0) failures.push('missing PRUNE_MARKER')

    // 2,000-turn long-horizon aged prune latency probe (< 25ms)
    const stressSession = ctx.sessions.create(SessionId('probe-p6-2000-turns'))
    const grepPayload = 'src/f.ts:1: const sym = 1;\n' + 'match line\n'.repeat(80)
    const errPayload = `HEAD_LOG\n${'E'.repeat(1800)}\nFATAL_STACK: at src/f.ts:1`
    for (let turn = 1; turn <= 2000; turn += 1) {
      const mod = turn % 4
      if (mod === 1) {
        appendBenchToolTurn(stressSession, turn, 'bash', `s-err-${turn}`, errPayload, {
          args: { command: `pnpm exec vitest run packages/p${turn % 20}/a.spec.ts` },
          isError: true,
        })
      } else if (mod === 2) {
        appendBenchToolTurn(stressSession, turn, 'bash', `s-ok-${turn}`, 'PASS', {
          args: { command: `pnpm exec vitest run packages/p${(turn - 1) % 20}/a.spec.ts` },
          isError: false,
        })
      } else if (turn <= 1000) {
        appendBenchToolTurn(stressSession, turn, 'grep', `s-grep-${turn}`, grepPayload, {
          args: { pattern: `sym${turn % 10}`, path: 'src' },
        })
      } else {
        appendBenchToolTurn(stressSession, turn, 'edit_file', `s-edit-${turn}`, 'Updated file', {
          args: { path: `src/f-${turn % 10}.ts` },
        })
      }
    }
    await ctx.toolResultPruner.foldSupersededSearches(stressSession, { protectRecentUserTurns: 2 })
    ctx.toolResultPruner.pruneAgedToolResults(stressSession, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 1200,
      agedHeadChars: 400,
      agedTailChars: 300,
    })

    appendBenchToolTurn(stressSession, 2001, 'grep', 's-grep-2001', grepPayload, {
      args: { pattern: 'sym0', path: 'src' },
    })
    appendBenchToolTurn(stressSession, 2002, 'bash', 's-err-2002', errPayload, {
      args: { command: 'pnpm exec vitest run packages/p0/a.spec.ts' },
      isError: true,
    })
    appendBenchToolTurn(stressSession, 2003, 'bash', 's-ok-2003', 'PASS', {
      args: { command: 'pnpm exec vitest run packages/p0/a.spec.ts' },
      isError: false,
    })
    appendBenchToolTurn(stressSession, 2004, 'edit_file', 's-edit-2004', 'Updated', {
      args: { path: 'src/f-0.ts' },
    })

    const aged2000T0 = performance.now()
    const aged2000Res = ctx.toolResultPruner.pruneAgedToolResults(stressSession, {
      protectRecentUserTurns: 2,
      agedThresholdChars: 1200,
      agedHeadChars: 400,
      agedTailChars: 300,
    })
    const aged2000TurnMs = Number((performance.now() - aged2000T0).toFixed(3))

    if (aged2000Res.pruned.length !== 1) {
      failures.push(`expected 1 incremental aged prune at 2000-turn boundary, got ${aged2000Res.pruned.length}`)
    }
    if (aged2000TurnMs >= 25) {
      failures.push(`2000-turn aged prune latency ${aged2000TurnMs}ms >= 25ms ceiling`)
    }
    if (llmSpy.callCount !== 0) {
      failures.push(`unexpected LLM calls in P6: ${llmSpy.callCount}`)
    }

    ctx.emit('session/disposed', session)
    ctx.emit('session/disposed', stressSession)
    await ctx.fiber.dispose()

    const autoSpillAfter = listAutoSpillDirs()
    const leakedSpillDirs = autoSpillAfter.filter(name => !autoSpillBefore.has(name))
    if (leakedSpillDirs.length > 0) {
      failures.push(`leaked auto spill directories after disposal: ${leakedSpillDirs.join(', ')}`)
    }

    return {
      llmCalls: llmSpy.callCount,
      probe: {
        id: 'p6-layer1-context-economics',
        label: 'P6: Layer-1 0-LLM context economics, 2000-turn aged prune & spill cleanup',
        passed: failures.length === 0,
        durationMs: Number((performance.now() - t0).toFixed(3)),
        summary: `chars=${charsBefore}->${charsAfter} (-${reductionPct}%), passMs=${passMs}ms, aged2000Ms=${aged2000TurnMs}ms, prunes=${compactionPruneEvents}, leakedSpills=${leakedSpillDirs.length}, llmCalls=${llmSpy.callCount}`,
        metrics: {
          charsBefore,
          charsAfter,
          reductionPercent: reductionPct,
          layer1PassMs: passMs,
          aged2000TurnMs,
          under25msTarget: aged2000TurnMs < 25,
          staleReadPrunedCount: staleRes.pruned.length,
          supersededSearchPrunedCount: searchRes.pruned.length,
          compactionPruneEventCount: compactionPruneEvents,
          leakedSpillDirCount: leakedSpillDirs.length,
          llmCalls: llmSpy.callCount,
        },
        failures,
      },
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Execute all 6 deterministic compaction fidelity and context-economics probes.
 * @returns Structured benchmark report with exact per-probe metrics and pass/fail verdicts.
 */
export async function runCompactionProbes(): Promise<CompactionProbesReport> {
  const start = performance.now()
  const outcomes: ProbeOutcome[] = [
    await runP1ReversibleSpill(),
    await runP2ProtectedToolImmunity(),
    await runP3ErrorPreservingMasking(),
    await runP4AnchoredPromptContract(),
    await runP5TailTaskAnchor(),
    await runP6Layer1Economics(),
  ]
  const probes = outcomes.map(o => o.probe)
  const passedProbes = probes.filter(p => p.passed).length
  const llmCallCount = outcomes.reduce((sum, o) => sum + o.llmCalls, 0)
  return {
    generatedAt: new Date().toISOString(),
    passed: passedProbes === probes.length,
    totalProbes: probes.length,
    passedProbes,
    failedProbes: probes.length - passedProbes,
    totalDurationMs: Number((performance.now() - start).toFixed(3)),
    llmCallCount,
    probes,
  }
}

async function main(): Promise<void> {
  const asJson = process.argv.includes('--json')
  const report = await runCompactionProbes()
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(
      `eval-compaction-probes: ${report.passedProbes}/${report.totalProbes} passed `
      + `in ${report.totalDurationMs}ms (llmCalls=${report.llmCallCount})\n`,
    )
    for (const probe of report.probes) {
      const tag = probe.passed ? 'PASS' : 'FAIL'
      process.stdout.write(`  [${tag}] ${probe.label} — ${probe.summary}\n`)
      for (const failure of probe.failures) {
        process.stdout.write(`         ! ${failure}\n`)
      }
    }
  }
  if (!report.passed) process.exitCode = 1
}

const isEntrypoint = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isEntrypoint) {
  await main()
}
