import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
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
} from '@deepseek-ai/dsh-llm'
import SessionStore, {
  Session,
  SessionId,
  type SessionEvent,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'

type ToolResultMeta = NonNullable<SessionEvent<'tool/result'>['data']['meta']>
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { Agent } from '@deepseek-ai/dsh-agent'

const SIGNAL = new AbortController().signal
const MODEL = 'stale-read-model'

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
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '## Compact Summary\n- Done.' } }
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

function createRuntime(contextWindow: number): {
  ctx: Context
  pruner: ToolResultPruner
} {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  void new SessionStore(ctx)
  ctx.llm.registerAdapter([MODEL], new WindowAdapter(contextWindow))
  const pruner = new ToolResultPruner(ctx)
  return { ctx, pruner }
}

function mockAgent(session: Session): Agent {
  return {
    session,
    status: 'running',
    options: { provider: MODEL, model: MODEL },
  } as Agent
}

function initSessionHeader(session: Session, turn: number): void {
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

function makeReadContent(path: string, start: number, end: number, totalLines: number, fillChar: string, targetChars: number): string {
  const lineCount = Math.max(1, end - start + 1)
  const padPerLine = Math.max(10, Math.ceil(targetChars / lineCount))
  const lines: string[] = []
  for (let n = start; n <= end; n += 1) {
    lines.push(`${n}: ${fillChar.repeat(padPerLine)}`)
  }
  const footer = end < totalLines
    ? `(Showing lines ${start}-${end} of ${totalLines}. Use offset=${end + 1} to continue.)`
    : `(End of file - total ${totalLines} lines)`
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n\n${footer}\n</content>`
}

function makeReadMeta(path: string, offset: number, end: number, totalLines: number): ToolResultMeta {
  const lines: Array<{ number: number; text: string }> = []
  for (let n = offset; n <= end; n += 1) {
    lines.push({ number: n, text: `line-${n}` })
  }
  return { path, offset, totalLines, lines }
}

interface TurnAction {
  readonly call: string
  readonly toolName: 'read' | 'edit'
  readonly path: string
  readonly text: string
  readonly args: Record<string, unknown>
  readonly meta?: ToolResultMeta
}

function appendCodingTurn(session: Session, turn: number, actions: readonly TurnAction[]): SessionSeq[] {
  session.append('turn/start', { turn })
  if (turn === 1) initSessionHeader(session, turn)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn}: edit and inspect workflow` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })

  const seqs: SessionSeq[] = []
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]
    if (action === undefined) continue
    const step = i + 1
    const callId = ToolCallId(action.call)
    const rawArgs = JSON.stringify(action.args)
    session.append('step/start', { turn, step })
    session.append('assistant/message', {
      turn,
      step,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: action.toolName, arguments: rawArgs }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step, callId, name: action.toolName, arguments: '{}' })
    const res = session.append('tool/result', {
      turn,
      step,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: action.text }],
        isError: false,
      }),
      ...action.meta === undefined ? {} : { meta: action.meta },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    seqs.push(res.seq)
  }

  const finalStep = actions.length + 1
  session.append('step/start', { turn, step: finalStep })
  session.append('assistant/message', {
    turn,
    step: finalStep,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `Completed turn ${turn}.` }],
      source: { kind: 'model', provider: MODEL, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: finalStep })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return seqs
}

function buildStaleReadCodingSession(id: string): {
  session: Session
  staleSeqs: SessionSeq[]
  latestSeq: SessionSeq
} {
  const session = Session.create(SessionId(id))
  const filePath = '/repo/src/editor.ts'

  // Turn 1: read v1 (4000 chars, lines 1-20) -> edit -> non-identical across turns so dedup cannot fold!
  const [seqRead1] = appendCodingTurn(session, 1, [
    {
      call: 'read-1',
      toolName: 'read',
      path: filePath,
      args: { file_path: filePath, offset: 1, limit: 20 },
      text: makeReadContent(filePath, 1, 20, 40, 'A', 4_000),
      meta: makeReadMeta(filePath, 1, 20, 40),
    },
    {
      call: 'edit-1',
      toolName: 'edit',
      path: filePath,
      args: { file_path: filePath },
      text: `The file ${filePath} has been updated successfully.`,
      meta: { path: filePath, diffs: [] },
    },
  ])

  // Turn 2: read v2 (4000 chars, lines 1-30) -> edit
  const [seqRead2] = appendCodingTurn(session, 2, [
    {
      call: 'read-2',
      toolName: 'read',
      path: filePath,
      args: { file_path: filePath, offset: 1, limit: 30 },
      text: makeReadContent(filePath, 1, 30, 40, 'B', 4_000),
      meta: makeReadMeta(filePath, 1, 30, 40),
    },
    {
      call: 'edit-2',
      toolName: 'edit',
      path: filePath,
      args: { file_path: filePath },
      text: `The file ${filePath} has been updated successfully.`,
      meta: { path: filePath, diffs: [] },
    },
  ])

  // Turn 3: read v3 (4000 chars, lines 1-35) -> edit
  const [seqRead3] = appendCodingTurn(session, 3, [
    {
      call: 'read-3',
      toolName: 'read',
      path: filePath,
      args: { file_path: filePath, offset: 1, limit: 35 },
      text: makeReadContent(filePath, 1, 35, 40, 'C', 4_000),
      meta: makeReadMeta(filePath, 1, 35, 40),
    },
    {
      call: 'edit-3',
      toolName: 'edit',
      path: filePath,
      args: { file_path: filePath },
      text: `The file ${filePath} has been updated successfully.`,
      meta: { path: filePath, diffs: [] },
    },
  ])

  // Turn 4: full covering read v4 (4000 chars, lines 1-40)
  const [seqRead4] = appendCodingTurn(session, 4, [
    {
      call: 'read-4',
      toolName: 'read',
      path: filePath,
      args: { file_path: filePath, offset: 1, limit: 40 },
      text: makeReadContent(filePath, 1, 40, 40, 'D', 4_000),
      meta: makeReadMeta(filePath, 1, 40, 40),
    },
  ])

  session.append('turn/start', { turn: 5 })
  if (seqRead1 === undefined || seqRead2 === undefined || seqRead3 === undefined || seqRead4 === undefined) {
    throw new Error('expected read seqs')
  }
  return {
    session,
    staleSeqs: [seqRead1, seqRead2, seqRead3],
    latestSeq: seqRead4,
  }
}

describe('BasicCompactionEngine stale file-read folding integration', () => {
  it('performs zero surface mutations below progressiveMaskTokens to preserve KV-cache prefix stability', async () => {
    const { ctx, pruner } = createRuntime(25_000)
    const foldSpy = vi.spyOn(pruner, 'foldSupersededFileReads')
    const { session } = buildStaleReadCodingSession('stale-below-mask')

    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(Math.floor(25_000 * 0.55))

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })

    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(session.surface.replaceGeneration).toBe(0)
    expect(foldSpy).not.toHaveBeenCalled()
    expect(engine.seenInputs).toHaveLength(0)
  })

  it('folds superseded file reads at the progressive-mask checkpoint with 0 LLM calls and skips lossy aged masking', async () => {
    const { ctx, pruner } = createRuntime(6_500)
    const dedupSpy = vi.spyOn(pruner, 'deduplicateRepeatedToolResults')
    const foldSpy = vi.spyOn(pruner, 'foldSupersededFileReads')
    const agedSpy = vi.spyOn(pruner, 'pruneAgedToolResults')
    const infoSpy = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    onTestFinished(() => { infoSpy.mockRestore() })

    const { session, staleSeqs, latestSeq } = buildStaleReadCodingSession('stale-progressive-mask')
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

    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(dedupSpy).toHaveBeenCalledTimes(1)
    expect(foldSpy).toHaveBeenCalledTimes(1)
    expect(agedSpy).not.toHaveBeenCalled()
    expect(engine.seenInputs).toHaveLength(0)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('stale file-read folding: replaced 3 stale read(s)'),
    )
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('below full compaction threshold'),
    )

    for (const seq of staleSeqs) {
      expect(session.surface.nodes).not.toContain(seq)
    }
    expect(session.surface.nodes).toContain(latestSeq)

    const afterTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(afterTokens).toBeLessThan(Math.floor(6_500 * 0.55))
    const replayed = Session.create(session.id, session.snapshotEvents())
    expect(replayed.deriveMessages()).toEqual(session.deriveMessages())
    expect(ctx.tokenMeter.measure(replayed).totalTokens).toBe(afterTokens)
  })

  it('folds superseded file reads before proactive AgentFold and skips pruneSession and LLM calls when pressure clears', async () => {
    const { ctx, pruner } = createRuntime(7_500)
    const foldSpy = vi.spyOn(pruner, 'foldSupersededFileReads')
    const pruneSpy = vi.spyOn(pruner, 'pruneSession')
    const infoSpy = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    onTestFinished(() => { infoSpy.mockRestore() })

    const { session, staleSeqs, latestSeq } = buildStaleReadCodingSession('stale-proactive-fold')
    const thresholdTokens = Math.floor(7_500 * 0.8)
    const proactiveThreshold = Math.floor(thresholdTokens * 0.55)
    const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
    expect(beforeTokens).toBeGreaterThanOrEqual(proactiveThreshold)
    expect(beforeTokens).toBeLessThan(thresholdTokens)

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
      progressiveMaskRatio: false,
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.55,
        minSpanTokens: 200,
        minToolCalls: 1,
        retainRecentSubtasks: 1,
      },
    })

    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(foldSpy).toHaveBeenCalledTimes(1)
    expect(pruneSpy).not.toHaveBeenCalled()
    expect(engine.seenInputs).toHaveLength(0)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('before proactive subtask fold'),
    )
    for (const seq of staleSeqs) {
      expect(session.surface.nodes).not.toContain(seq)
    }
    expect(session.surface.nodes).toContain(latestSeq)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(proactiveThreshold)
  })

  it('folds superseded file reads at full threshold (>=80%) with 0 LLM calls and skips pruneSession when pressure drops below threshold', async () => {
    const { ctx, pruner } = createRuntime(5_200)
    const dedupSpy = vi.spyOn(pruner, 'deduplicateRepeatedToolResults')
    const foldSpy = vi.spyOn(pruner, 'foldSupersededFileReads')
    const pruneSpy = vi.spyOn(pruner, 'pruneSession')
    const infoSpy = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    onTestFinished(() => { infoSpy.mockRestore() })

    const { session, staleSeqs, latestSeq } = buildStaleReadCodingSession('stale-full-threshold')
    const thresholdTokens = Math.floor(5_200 * 0.8)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeGreaterThanOrEqual(thresholdTokens)

    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })

    expect(await engine.compactIfNeeded(mockAgent(session), 'pressure', SIGNAL)).toBeNull()
    expect(dedupSpy).toHaveBeenCalledTimes(1)
    expect(foldSpy).toHaveBeenCalledTimes(1)
    expect(pruneSpy).not.toHaveBeenCalled()
    expect(engine.seenInputs).toHaveLength(0)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('stale file-read folding: replaced 3 stale read(s)'),
    )
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('before compaction'),
    )
    for (const seq of staleSeqs) {
      expect(session.surface.nodes).not.toContain(seq)
    }
    expect(session.surface.nodes).toContain(latestSeq)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(thresholdTokens)
  })

  it('runs stale file-read folding before pruneSession and summarization on context-overflow recovery', async () => {
    const { ctx, pruner } = createRuntime(5_200)
    const order: string[] = []
    const origDedup = pruner.deduplicateRepeatedToolResults.bind(pruner)
    const origFold = pruner.foldSupersededFileReads.bind(pruner)
    const origPrune = pruner.pruneSession.bind(pruner)
    vi.spyOn(pruner, 'deduplicateRepeatedToolResults').mockImplementation((s, opts) => {
      order.push('dedup')
      return origDedup(s, opts)
    })
    vi.spyOn(pruner, 'foldSupersededFileReads').mockImplementation((s, opts) => {
      order.push('fold')
      return origFold(s, opts)
    })
    vi.spyOn(pruner, 'pruneSession').mockImplementation((s) => {
      order.push('prune')
      return origPrune(s)
    })
    const infoSpy = vi.spyOn(ctx.logger, 'info').mockImplementation(() => {})
    onTestFinished(() => { infoSpy.mockRestore() })

    const { session, staleSeqs } = buildStaleReadCodingSession('stale-context-overflow')
    const engine = new SpyCompactionEngine(ctx, {
      auto: false,
      headroomTokens: 0,
      maxTokens: 2048,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    })

    const result = await engine.compactIfNeeded(mockAgent(session), 'context-overflow', SIGNAL)
    expect(result).not.toBeNull()
    expect(order).toEqual(['dedup', 'fold', 'prune'])
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('before context-overflow recovery'),
    )
    for (const seq of staleSeqs) {
      expect(session.surface.nodes).not.toContain(seq)
    }
    expect(engine.seenInputs).toHaveLength(1)
  })
})
