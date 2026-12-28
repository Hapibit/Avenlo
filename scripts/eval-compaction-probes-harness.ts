/**
 * Shared deterministic harness helpers and test-double engines for
 * `scripts/eval-compaction-probes.ts`.
 *
 * @module scripts/eval-compaction-probes-harness
 */

import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import BasicCompactionEngine from '../packages/compaction/compaction-basic/src/index.ts'
import {
  extractStructuredAnchors,
  selectCompactionInstruction,
  type SummarizationInput,
  type SummaryResult,
} from '../packages/compaction/compaction-basic/src/summarizer.ts'
import {
  LlmAdapter,
  createMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'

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

/** Aggregate report returned by `runCompactionProbes`. */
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

/** Internal probe execution outcome including observed LLM invocation count. */
export interface ProbeOutcome {
  readonly probe: CompactionProbeResult
  readonly llmCalls: number
}

/** Counting LLM adapter spy proving zero unexpected model calls in Layer-1 probes. */
export class CountingLlmSpyAdapter extends LlmAdapter {
  callCount = 0

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.callCount += 1
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'unexpected' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Deterministic offline compaction engine capturing summarization inputs and anchor output. */
export class ProbeCompactionEngine extends BasicCompactionEngine {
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

/** Create an unpublished isolated session for deterministic compaction probes. */
export async function createBenchSession(ctx: Context, rawId: string): Promise<Session> {
  return await createUnpublishedSession(ctx, { id: brandString<SessionId>(rawId) })
}

/** Append one synthetic user + tool-call + tool-result turn to a benchmark session. */
export function appendBenchToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  outputText: string,
  options: { readonly args?: Record<string, unknown>; readonly isError?: boolean } = {},
): SessionSeq {
  const callId = brandString<ToolCallId>(callIdStr)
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

/** Count total tool-result text characters visible on the current session surface. */
export function surfaceToolTextChars(session: Session): number {
  let total = 0
  for (const msg of session.deriveMessages()) {
    if (msg.role !== 'tool') continue
    for (const block of msg.content) {
      if (block.type === 'text') total += block.text.length
    }
  }
  return total
}

/** Return the concatenated surface text for a single tool call ID. */
export function surfaceToolTextForCall(session: Session, callIdStr: string): string {
  const targetId = brandString<ToolCallId>(callIdStr)
  for (const msg of session.deriveMessages()) {
    if (msg.role !== 'tool' || msg.toolCallId !== targetId) continue
    return msg.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('')
  }
  return ''
}

/** List temporary auto-spill directories currently present under `os.tmpdir()`. */
export function listAutoSpillDirs(): string[] {
  return readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-'))
}
