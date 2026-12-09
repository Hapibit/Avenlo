import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

function createPruner() {
  const ctx = new Context()
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  return { ctx, pruner: new ToolResultPruner(ctx) }
}

function appendTurn(
  session: Session,
  turn: number,
  toolName: string,
  args: Record<string, unknown>,
  text: string,
  isError = false,
) {
  const callId = ToolCallId(`tc-${turn}-${toolName}`)
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: JSON.stringify(args) })
  const res = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return res.seq
}

describe('Error-preserving observation masking & Avenlo graph stale-read folding', () => {
  it('preserves tail-heavy stack traces on aged error tool results while aggressively compressing bulky non-error reads', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('error-preserving-mask'))

    const verboseBuildHeader = 'INFO compiling module...\n'.repeat(180)
    const crucialTailStack = '\nFATAL TypeError: Cannot read properties of undefined (reading "workspaceId")\n'
      + '  at isRecentNoteVisibleInView (packages/avenlo/memory/src/store.ts:118:42)\n'
      + '  at MemoryStore.recentNotes (packages/avenlo/memory/src/store.ts:955:11)\n'
      + 'AssertionError: expected 0 to equal 1 [EXACT_TAIL_DIAGNOSTIC_MARKER]'
    const agedErrorText = `${verboseBuildHeader}${'M'.repeat(1200)}${crucialTailStack}`
    const agedNormalRead = `HEAD_DOC:${'L'.repeat(5000)}:TAIL_DOC`

    appendTurn(session, 1, 'bash', { command: 'vitest' }, agedErrorText, true)
    appendTurn(session, 2, 'read_file', { path: 'src/big.ts' }, agedNormalRead, false)
    // Two recent turns remain protected verbatim
    appendTurn(session, 3, 'read_file', { path: 'src/recent1.ts' }, 'recent-1', false)
    appendTurn(session, 4, 'read_file', { path: 'src/recent2.ts' }, 'recent-2', false)

    const result = pruner.pruneAgedToolResults(session)
    expect(result.pruned).toHaveLength(2)

    const messages = session.deriveMessages().filter(m => m.role === 'tool')
    const errorMsgText = messages[0]?.content.map(b => b.type === 'text' ? b.text : '').join('') ?? ''
    const normalMsgText = messages[1]?.content.map(b => b.type === 'text' ? b.text : '').join('') ?? ''

    // Aged error keeps its full crucial tail diagnostic & stack trace (tail-heavy preservation)
    expect(errorMsgText).toContain('EXACT_TAIL_DIAGNOSTIC_MARKER')
    expect(errorMsgText).toContain('isRecentNoteVisibleInView')
    expect(errorMsgText.length).toBeGreaterThan(normalMsgText.length)
    // Aged normal read is tightly masked (>70% char reduction)
    expect(normalMsgText.length).toBeLessThan(1400)
    expect(result.charsRemoved).toBeGreaterThan(5000)
  })

  it('losslessly folds stale avenlo_graph_read outputs superseded by avenlo_graph_patch or avenlo_graph_write', () => {
    const { pruner } = createPruner()
    const session = Session.create(SessionId('graph-stale-fold'))

    const largeGraphJson = JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, label: `Node ${i}`, description: 'X'.repeat(60) })),
      edges: [],
    })
    appendTurn(session, 1, 'avenlo_graph_read', { path: '.avenlo/graphs/arch.graph.json' }, largeGraphJson)
    appendTurn(session, 2, 'avenlo_graph_patch', { path: '.avenlo/graphs/arch.graph.json' }, 'patched 1 node')
    appendTurn(session, 3, 'read_file', { path: 'README.md' }, 'recent turn')

    const folded = pruner.foldSupersededFileReads(session)
    expect(folded.pruned).toHaveLength(1)
    expect(folded.charsRemoved).toBeGreaterThan(1000)

    const firstTool = session.deriveMessages().find(m => m.role === 'tool')
    const text = firstTool?.content.map(b => b.type === 'text' ? b.text : '').join('') ?? ''
    expect(text).toContain('Stale file read of .avenlo/graphs/arch.graph.json')
    expect(text).toContain('file was modified later')
  })
})
