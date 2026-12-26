/**
 * Hard-assertion verification suite for Wave 1 Hybrid Compaction Contracts 1–4:
 * - Contract 1: Summarization Request Prefix KV-Cache Conservation (byte-identical prefix + no `options.system`)
 * - Contract 2: AgentFold proactive & explicit folding with 5 upstream options and `quoteTokens = 0` mutex
 * - Contract 3: PreCompactionCache key completeness (`answeredRoute`, `omittedSeqs`, `toolResultLimits`,
 *   `quoteTokens`, `checkpointLimitTokens`, region/fold/focus) and bare-summary-only caching with mandatory
 *   `frameSummary` + `checkpointLimitTokens` re-validation on cache hit
 * - Contract 4: 8-Section Anchors & `<recent-messages>` independent hard quotas
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createDetachedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import {
  buildPreCompactionKey,
  PreCompactionCache,
  preCompactionKeysEqual,
  toCachedBareSummary,
} from '@deepseek-ai/dsh-compaction-basic/src/precompact.ts'
import {
  buildSummarizationInput,
  compactSurfaceRegion,
} from '@deepseek-ai/dsh-compaction-basic/src/region.ts'
import {
  extractStructuredAnchors,
  formatStructuredAnchors,
  MAX_ANCHOR_BLOCK_CHARS,
  selectCompactionInstruction,
  type SummarizationInput,
  type SummaryResult,
} from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  type ContextFormed,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
    'avenlo-memory': { kind: 'avenlo-memory'; form?: 'recall' | 'notice' } & ContextFormed
  }
}

const MODEL = 'mock-model'
const SIGNAL = new AbortController().signal

class CapturingAdapter extends LlmAdapter {
  readonly captured: GenerateOptions[] = []
  summaryText = '## Primary Request and Intent\n- Compact summary.\n## Next Step\n- Continue.'

  constructor(private readonly contextWindow = 16_384) {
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

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.captured.push(options)
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.summaryText } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeAgent(session: Session, provider = MODEL, model = MODEL): Agent {
  let active = false
  const stub: Pick<Agent, 'session' | 'status' | 'options' | 'model' | 'runMaintenance'> = {
    session,
    get status() {
      return active ? 'running' : 'idle'
    },
    options: { provider, model },
    model: {
      current: () => ({ provider, model }),
      select: () => undefined,
    },
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      active = true
      try {
        return await task(new AbortController().signal)
      } finally {
        active = false
      }
    },
  }
  return stub as Agent
}

function createHarness(contextWindow = 16_384): {
  ctx: Context
  adapter: CapturingAdapter
} {
  const ctx = new Context()
  const adapter = new CapturingAdapter(contextWindow)
  new MemorySessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  const llm = new LlmRuntime(ctx)
  llm.registerAdapter([MODEL, 'alt'], adapter)
  new TokenMeter(ctx)
  return { ctx, adapter }
}

const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()
    await ctx?.fiber.dispose()
  }
})

describe('Contract 1 — Summarization Request Prefix KV-Cache Conservation', () => {
  it('sends a byte-identical prefix (system, tools, runtime-context, avenlo-memory, dialogue) with no options.system', async () => {
    const { ctx, adapter } = createHarness(32_768)
    activeContexts.push(ctx)
    const engine = new BasicCompactionEngine(ctx, { auto: false, headroomTokens: 0, maxTokens: 512, minSummaryTokens: 64 })
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('kv-prefix-conservation') })

    const tools: ToolSchema[] = [
      { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ]
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL }, tools },
      reason: 'initial',
    })
    session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('STATIC SYSTEM CONSTITUTION'),
    }, { surfaceOp: 'append' })

    const rtEvent = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<runtime_context>cwd=/workspace/repo; time=2026-01-01</runtime_context>' }],
      source: { kind: 'runtime-context' },
    }), { surfaceOp: 'append' })

    const memEvent = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<avenlo_memory>recalled fact: stale note about /tmp/old.txt</avenlo_memory>' }],
      source: { kind: 'avenlo-memory', form: 'recall' },
    }), { surfaceOp: 'append' })

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Please inspect src/app.ts and preserve strict backwards compatibility. ' + 'detail '.repeat(120) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const endEvent = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Inspected src/app.ts and verified the handler.' + ' details'.repeat(100) }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    // Append a newer turn AFTER the compaction boundary so the main request has a longer tail.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Next turn after boundary' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    // Main conversation request up to the compaction boundary (system + rt + mem + user + assistant = 5 messages).
    const mainConversationMessages = session.deriveMessages()
    const compactionBoundaryCount = 5
    const mainPrefixBytes = Buffer.from(JSON.stringify({
      system: undefined,
      tools,
      messages: mainConversationMessages.slice(0, compactionBoundaryCount),
    }), 'utf8')

    // Build summarization input directly and assert runtime-context & avenlo-memory are strictly preserved in order.
    const shadowedSeqs = session.surface.nodes.slice(1, compactionBoundaryCount)
    const built = buildSummarizationInput(session, shadowedSeqs)
    expect(built.messages).toHaveLength(compactionBoundaryCount)
    expect(built.messages[1]?.role === 'user' && built.messages[1].source.kind).toBe('runtime-context')
    expect(built.messages[2]?.role === 'user' && built.messages[2].source.kind).toBe('avenlo-memory')

    // Execute real compaction through BasicCompactionEngine -> summarizeWithLlm -> adapter.stream().
    const owner = makeAgent(session)
    await engine.compactRegion(rtEvent.seq, endEvent.seq, owner, SIGNAL)

    expect(adapter.captured).toHaveLength(1)
    const summaryRequest = adapter.captured[0]!
    expect(summaryRequest).not.toHaveProperty('system')
    expect(summaryRequest.tools).toEqual(tools)

    // Hard byte-identical assertion: message prefix + tools + absent options.system match the main conversation!
    const summaryPrefixBytes = Buffer.from(JSON.stringify({
      system: 'system' in summaryRequest ? summaryRequest.system : undefined,
      tools: summaryRequest.tools,
      messages: summaryRequest.messages.slice(0, -1),
    }), 'utf8')
    expect(Buffer.compare(summaryPrefixBytes, mainPrefixBytes)).toBe(0)

    // Verify 8-section template + transient snapshot ignore rule live ONLY in the tail user message.
    const tailMsg = summaryRequest.messages.at(-1)
    expect(tailMsg?.role).toBe('user')
    const tailText = tailMsg?.content[0]?.type === 'text' ? tailMsg.content[0].text : ''
    expect(tailText).toContain('## Primary Request and Intent')
    expect(tailText).toContain('## Critical Context')
    expect(tailText).toContain('Ignore stale transient runtime-context snapshots')

    // Output-side decontamination: extracted anchors MUST NOT pull stale paths from transient runtime-context / avenlo-memory.
    const anchors = extractStructuredAnchors(built.messages)
    expect(anchors.filePaths).toContain('src/app.ts')
    expect(anchors.filePaths).not.toContain('/tmp/old.txt')
    expect(memEvent.seq).toBeGreaterThan(rtEvent.seq)
  })
})

describe('Contract 2 — AgentFold with 5 upstream options & quoteTokens = 0 mutex', () => {
  it('enforces quoteTokens = 0 during AgentFold granular folding even with retainTail=false and huge quoteTokens', async () => {
    const { ctx, adapter } = createHarness(32_768)
    activeContexts.push(ctx)
    adapter.summaryText = '## Subtask Goal\n- Audited config.\n## Outcome and Decisions\n- All checks green.'
    const engine = new BasicCompactionEngine(ctx, {
      auto: false,
      retainTail: false,
      quoteTokens: 32_768,
      headroomTokens: 0,
      maxTokens: 512,
      minSummaryTokens: 64,
      proactiveFold: {
        enabled: true,
        triggerRatio: 0.4,
        minSpanTokens: 100,
        minToolCalls: 2,
        retainRecentSubtasks: 1,
      },
    })

    const sessionData = await ctx.sessionData.create(brandString<SessionId>('agentfold-mutex'))
    const session = ctx.sessions.prepare(sessionData, { mode: 'create' })
    ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })

    // Subtask 1 (completed, tool-heavy): would fail shrink if quoteTokens=32768 quoted its full text!
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Subtask 1: inspect module A ' + 'context '.repeat(120) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const c1 = brandString<ToolCallId>('af-c1')
    const c2 = brandString<ToolCallId>('af-c2')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: c1, name: 'read_file', arguments: '{"path":"src/a.ts"}' },
          { type: 'tool-call', id: c2, name: 'read_file', arguments: '{"path":"src/b.ts"}' },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: c1, content: [{ type: 'text', text: 'content A '.repeat(120) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: c2, content: [{ type: 'text', text: 'content B '.repeat(120) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    session.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Completed subtask 1 analysis.' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Subtask 2 (recent, retained verbatim)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Subtask 2: now implement feature B' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const owner = makeAgent(session)
    const folded = await engine.foldCompletedSubtask(owner, SIGNAL)
    expect(folded).not.toBeNull()

    const checkpoint = session.deriveMessages().find(m => m.role === 'user' && m.source.kind === 'compact-checkpoint')
    expect(checkpoint).toBeDefined()
    const checkpointText = checkpoint!.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    // Mutex proof: NO <recent-messages> quoted inside AgentFold checkpoint!
    expect(checkpointText).not.toContain('<recent-messages>')
    expect(checkpointText).toContain('<compacted-summary>')
    // Granular instruction was sent in tail user message.
    const tailText = adapter.captured[0]?.messages.at(-1)?.content[0]
    expect(tailText?.type === 'text' ? tailText.text : '').toContain('AgentFold')
  })
})

describe('Contract 3 — PreCompactionCache key completeness & bare-summary re-validation', () => {
  it('invalidates cache keys on ANY change to answeredRoute, omittedSeqs, toolResultLimits, quoteTokens, checkpointLimitTokens, foldMode, or focusInstruction', async () => {
    const { ctx } = createHarness()
    activeContexts.push(ctx)
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('precompact-keys') })
    const u1 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'first turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const a1 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'first reply' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    const baseParams = {
      session,
      start: u1.seq,
      end: a1.seq,
      shadowedSeqs: [u1.seq, a1.seq],
      targetKey: `${MODEL}/${MODEL}`,
      answeredRoute: { provider: MODEL, model: MODEL },
      omittedSeqs: [],
      toolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
      quoteTokens: 1024,
      checkpointLimitTokens: 4096,
      foldMode: 'deep' as const,
      focusInstruction: '',
    }

    const baseKey = buildPreCompactionKey(baseParams)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({ ...baseParams }))).toBe(true)

    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, answeredRoute: { provider: 'alt', model: 'alt' },
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, omittedSeqs: [u1.seq],
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, toolResultLimits: { thresholdChars: 4096, headChars: 2048, tailChars: 512 },
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, quoteTokens: 512,
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, checkpointLimitTokens: 2048,
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, foldMode: 'granular',
    }))).toBe(false)
    expect(preCompactionKeysEqual(baseKey, buildPreCompactionKey({
      ...baseParams, focusInstruction: 'preserve auth errors',
    }))).toBe(false)
  })

  it('caches ONLY the bare summary string and ALWAYS re-runs frameSummary + checkpointLimitTokens validation on cache hit', async () => {
    const { ctx } = createHarness()
    activeContexts.push(ctx)
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('precompact-bare-hit') })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const u1 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Long conversation history '.repeat(120) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const a1 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'Detailed engineering response '.repeat(120) }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    const cache = new PreCompactionCache({ ttlMs: 0 })
    const key = buildPreCompactionKey({
      session,
      start: u1.seq,
      end: a1.seq,
      shadowedSeqs: [u1.seq, a1.seq],
      targetKey: `${MODEL}/${MODEL}`,
      answeredRoute: { provider: MODEL, model: MODEL },
      omittedSeqs: [],
      toolResultLimits: undefined,
      quoteTokens: 2000,
      checkpointLimitTokens: 300,
      foldMode: 'deep',
      focusInstruction: '',
    })

    const bareSummary: SummaryResult = {
      summary: [{ type: 'text', text: 'Short bare summary.' }],
      provider: MODEL,
      model: MODEL,
    }
    expect(toCachedBareSummary(bareSummary).summaryText).toBe('Short bare summary.')
    expect(toCachedBareSummary(bareSummary).summaryText).not.toContain('<compacted-summary>')

    cache.start(session, key, () => Promise.resolve(bareSummary))
    // Wait a microtask for ready status.
    await Promise.resolve()

    let llmCalls = 0
    const result = await compactSurfaceRegion(
      {
        meter: ctx.tokenMeter,
        fileText: ref => `<file ${ref.name}>`,
        summarize: (_input: SummarizationInput): Promise<SummaryResult> => {
          llmCalls += 1
          return Promise.resolve(bareSummary)
        },
        recover: () => false,
        shorten: () => null,
        consumePreCompaction: (targetSession, lookup, _owner, sig) => cache.consume(
          targetSession,
          buildPreCompactionKey({
            session: targetSession,
            start: lookup.start,
            end: lookup.end,
            shadowedSeqs: lookup.shadowedSeqs,
            targetKey: `${MODEL}/${MODEL}`,
            answeredRoute: { provider: MODEL, model: MODEL },
            omittedSeqs: lookup.omittedSeqs,
            toolResultLimits: lookup.toolResultLimits,
            quoteTokens: lookup.quoteTokens,
            checkpointLimitTokens: lookup.checkpointLimitTokens,
            foldMode: lookup.foldMode ?? 'deep',
            focusInstruction: lookup.focusInstruction ?? '',
          }),
          sig,
        ),
      },
      session,
      u1.seq,
      a1.seq,
      makeAgent(session),
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        quoteTokens: 2000,
        quoteBeforeSummary: false,
        includeFailedToolCalls: false,
        checkpointLimitTokens: 300,
        maxSummaryOmissions: 3,
        toolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
      },
      SIGNAL,
    )

    expect(llmCalls).toBe(0)
    expect(result.summary).toEqual([{ type: 'text', text: 'Short bare summary.' }])
    const landed = session.deriveMessages()[0]!
    const landedText = landed.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    // frameSummary MUST have run on hit, AND checkpointLimitTokens (300) MUST have prevented 2000-token quote bloat!
    expect(landedText).toContain('<compacted-summary>')
    expect(ctx.tokenMeter.estimateMessage(landed)).toBeLessThan(300)
    cache.dispose()
  })
})

describe('Contract 4 — 8-Section Anchors & <recent-messages> Independent Hard Quotas', () => {
  it('enforces hard character quota on formatted anchors and preserves foldMode/focusInstruction selection', () => {
    const hugeMessages = Array.from({ length: 20 }, (_, i) => createUserMessage({
      content: [{
        type: 'text',
        text: `Must preserve strict constraint ${i}: never edit src/dir_${i}/module_${i}.ts because ${'rationale '.repeat(25)}`,
      }],
      source: { kind: 'user' },
    }))
    const anchors = extractStructuredAnchors(hugeMessages)
    const formatted = formatStructuredAnchors(anchors)
    expect(Array.from(formatted).length).toBeLessThanOrEqual(MAX_ANCHOR_BLOCK_CHARS)

    const capped = formatStructuredAnchors(anchors, 400)
    expect(Array.from(capped).length).toBeLessThanOrEqual(400)

    const focused = selectCompactionInstruction(hugeMessages, 'deep', 'focus on auth token validation')
    expect(focused).toContain('## Primary Request and Intent')
    expect(focused).toContain('USER COMPACTION FOCUS (HIGHEST PRIORITY)')
    expect(focused).toContain('focus on auth token validation')

    const granular = selectCompactionInstruction(hugeMessages, 'granular')
    expect(granular).toContain('## Subtask Goal')
  })
})
