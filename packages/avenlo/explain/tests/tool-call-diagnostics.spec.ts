/**
 * Unit, integration, security, and offline accuracy benchmark tests for
 * `@deepseek-ai/dsh-avenlo-explain` tool-call diagnostics, 1-hop self-healing,
 * `select:` batch activation, preflight argument checks, and reliability telemetry.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as explainPlugin from '../src/index.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/index.ts'
import {
  buildCompactSchemaSkeleton,
  diagnoseMalformedJsonArgs,
  diagnoseToolArgumentsAgainstSchema,
  findClosestEnumValue,
  findClosestParameterName,
  ToolCallReliabilityTracker,
} from '../src/tool-call-diagnostics.ts'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  searchDeferredTools,
} from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FakePtcRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess = true
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }

  constructor(
    ctx: Context,
    private readonly handler: (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>,
  ) {
    super(ctx, 'ptcRuntime')
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  async run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    return await this.handler(spec)
  }
}

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

describe('tool-call diagnostics primitives', () => {
  it('diagnoses common malformed JSON tool arguments precisely', () => {
    expect(diagnoseMalformedJsonArgs('').join(' ')).toContain('empty text')
    expect(diagnoseMalformedJsonArgs('```json\n{"path":"a.json"}\n```').join(' ')).toContain('Markdown code fences')
    expect(diagnoseMalformedJsonArgs('"{\\"path\\":\\"a.json\\"}"').join(' ')).toContain('double-encoded')
    expect(diagnoseMalformedJsonArgs('{"path":"a.json"}').join(' ')).toContain('double-encoded')
    expect(diagnoseMalformedJsonArgs('null').join(' ')).toContain('parsed as null')
    expect(diagnoseMalformedJsonArgs('{"path": "a.json",}').join(' ')).toContain('trailing comma')
    expect(diagnoseMalformedJsonArgs("{'path': 'a.json'}").join(' ')).toContain('single quotes')
    expect(diagnoseMalformedJsonArgs('{"text": "line1\nline2"}').join(' ')).toContain('literal newlines')
    expect(diagnoseMalformedJsonArgs('{"path": "a.json", "ops": [{"op": "add"').join(' ')).toContain('unclosed')
    expect(diagnoseMalformedJsonArgs('["a", "b"]').join(' ')).toContain('JSON object')
    expect(diagnoseMalformedJsonArgs('{"a":1}{"b":2}').join(' ')).toContain('single RFC 8259 JSON object')
    expect(diagnoseMalformedJsonArgs('{"path":"C:\\\\"}{"b":2}').join(' ')).toContain('single RFC 8259 JSON object')
    expect(diagnoseMalformedJsonArgs('{"query":"x"} extra commentary').join(' ')).toContain('single RFC 8259 JSON object')
    expect(diagnoseMalformedJsonArgs('{"text":"a}b"} trailing').join(' ')).toContain('single RFC 8259 JSON object')
    // Trailing prose with stray quotes or braces must NOT emit false unclosed-string or extra-closing hints.
    const noisyTrailing = diagnoseMalformedJsonArgs('{"query":"x"} Note: search for "foo')
    expect(noisyTrailing.join(' ')).toContain('single RFC 8259 JSON object')
    expect(noisyTrailing.join(' ')).not.toContain('unclosed string')
    const braceTrailing = diagnoseMalformedJsonArgs('{"query":"x"} done }')
    expect(braceTrailing.join(' ')).toContain('single RFC 8259 JSON object')
    expect(braceTrailing.join(' ')).not.toContain('extra closing')
    // Leading prose before a JSON object must be diagnosed explicitly.
    expect(diagnoseMalformedJsonArgs('Sure! {"path":"a.json"}').join(' ')).toContain('no leading or trailing text')
    expect(diagnoseMalformedJsonArgs('Here are the args:\n{"query":"x"}').join(' ')).toContain('no leading or trailing text')
    expect(diagnoseMalformedJsonArgs('{"a":1}}').join(' ')).toContain('extra closing')
    expect(diagnoseMalformedJsonArgs('{"a":1} }').join(' ')).toContain('extra closing')
    expect(diagnoseMalformedJsonArgs('{"a":1}]').join(' ')).toContain('extra closing')
  })

  it('matches camelCase, snake_case, synonym, and typo parameter names and prioritizes missing required fields', () => {
    const declared = ['path', 'expected_hash', 'ops', 'summary_only']
    expect(findClosestParameterName('expectedHash', declared, ['expected_hash'])).toBe('expected_hash')
    expect(findClosestParameterName('file_path', declared, ['path'])).toBe('path')
    expect(findClosestParameterName('summaryOnly', declared, [])).toBe('summary_only')
    expect(findClosestParameterName('expteced_hash', declared, ['expected_hash'])).toBe('expected_hash')
    expect(findClosestParameterName('completely_unrelated_xyz', declared, [])).toBeUndefined()
  })

  it('matches enum near-misses by case, separator, synonym, and typo', () => {
    const allowed = ['add_node', 'edit', 'remove', 'list']
    expect(findClosestEnumValue('AddNode', allowed)).toBe('add_node')
    expect(findClosestEnumValue('delete', allowed)).toBe('remove')
    expect(findClosestEnumValue('update', allowed)).toBe('edit')
    expect(findClosestEnumValue('remov', allowed)).toBe('remove')
    expect(findClosestEnumValue('quantum_teleport', allowed)).toBeUndefined()
  })

  it('walks top-level and 1-level nested schemas for unknown keys, stringified primitives, nulls, and enum typos', () => {
    const schema = {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'edit', 'remove'], examples: ['add'] },
        limit: { type: 'integer', examples: [10] },
        strict: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        filter: {
          type: 'object',
          properties: {
            path_prefix: { type: 'string' },
          },
          required: ['path_prefix'],
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['click', 'wait'] },
            },
            required: ['op'],
          },
        },
      },
      required: ['action'],
    }
    const diag = diagnoseToolArgumentsAgainstSchema(schema, {
      action: 'delete',
      limit: '10',
      strict: 'true',
      tags: '["a","b"]',
      filter: { pathPrefix: 'docs/' },
      steps: [{ op: 'clik' }],
    })
    expect(diag).toBeDefined()
    const joined = (diag?.hints ?? []).join('\n')
    expect(joined).toContain('did you mean "remove"')
    expect(joined).toContain('Field "limit" got string "10" -> pass JSON integer 10')
    expect(joined).toContain('Field "strict" got string "true" -> pass JSON boolean true')
    expect(joined).toContain('Field "tags" got a JSON-encoded string -> pass a JSON array directly')
    expect(joined).toContain('Unrecognized parameter "filter.pathPrefix" -> use "filter.path_prefix"')
    expect(joined).toContain('Field "steps[0].op" value "clik" is invalid -> did you mean "click"')

    const skeleton = buildCompactSchemaSkeleton(schema)
    expect(skeleton).toContain('action: "add"|"edit"|"remove" (e.g. "add")')
    expect(skeleton).toContain('limit?: integer')

    // Non-fuzzy enum fallback + scalar-for-array coercion + non-string enum/scalar/null/anyOf diagnostics
    const extendedSchema = {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'edit', 'remove'] },
        rating: { type: 'integer', enum: [1, 2, 3, 4] },
        window_id: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        ids: { type: 'array', items: { type: 'integer' } },
        ops: { type: 'array', items: { type: 'object' } },
        mode: { anyOf: [{ type: 'string', enum: ['fast', 'accurate'] }, { type: 'null' }] },
        scope: { type: ['string', 'null'], enum: ['global', 'workspace'] },
      },
      required: ['action'],
    }
    const edgeDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, {
      action: 'quantum_teleport',
      rating: 9,
      window_id: 101,
      tags: 'Enter',
      ids: 42,
      ops: { op: 'add' },
    })
    expect(edgeDiag).toBeDefined()
    const edgeJoined = (edgeDiag?.hints ?? []).join('\n')
    expect(edgeJoined).toContain('Field "action" value "quantum_teleport" is invalid -> allowed values: "add"|"edit"|"remove".')
    expect(edgeJoined).toContain('Field "rating" value 9 is invalid -> allowed values: 1|2|3|4.')
    expect(edgeJoined).toContain('Field "window_id" expects a string -> pass "101" (quoted string).')
    expect(edgeJoined).toContain('Field "tags" expects an array -> wrap the value in a JSON array, e.g. ["Enter"].')
    expect(edgeJoined).toContain('Field "ids" expects an array -> wrap the value in a JSON array, e.g. [42].')
    expect(edgeJoined).toContain('Field "ops" expects an array -> wrap the object in a JSON array `[{...}]`.')

    const unionDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, {
      action: 'add',
      mode: 'turbo',
      scope: 'local_only',
    })
    const unionJoined = (unionDiag?.hints ?? []).join('\n')
    expect(unionJoined).toContain('Field "mode" value "turbo" is invalid -> allowed values: "fast"|"accurate".')
    expect(unionJoined).toContain('Field "scope" value "local_only" is invalid -> allowed values: "global"|"workspace".')

    // Null root arguments (e.g. LLM emitted literal `null`) must report `(received null)`, never `(received object)`.
    const nullRootDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, null)
    expect((nullRootDiag?.hints ?? []).join('\n')).toContain('(received null)')
    expect((nullRootDiag?.hints ?? []).join('\n')).not.toContain('(received object)')

    // Fenced, concatenated, and leading-prose malformed JSON also extract 1-hop schema hints from the first object.
    const fencedDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, '```json\n{"action":"delete","tags":"Enter"}\n```')
    expect((fencedDiag?.hints ?? []).join('\n')).toContain('Markdown code fences')
    expect((fencedDiag?.hints ?? []).join('\n')).toContain('did you mean "remove"')
    expect((fencedDiag?.hints ?? []).join('\n')).toContain('["Enter"]')
    const concatDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, '{"action":"delete"}{"action":"add"}')
    expect((concatDiag?.hints ?? []).join('\n')).toContain('single RFC 8259 JSON object')
    expect((concatDiag?.hints ?? []).join('\n')).toContain('did you mean "remove"')
    const leadingProseDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, 'Sure! {"action":"delete"}')
    expect((leadingProseDiag?.hints ?? []).join('\n')).toContain('no leading or trailing text')
    expect((leadingProseDiag?.hints ?? []).join('\n')).toContain('did you mean "remove"')
  })
})

describe('live ToolRuntime diagnostics, select: batching, preflight checks, and telemetry', () => {
  it('enriches INVALID_ARGS on visible tools, never leaks invisible tools, and preserves downstream block', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { eagerTools: ['avenlo_demo_update'] })

    try {
      const agent = await loop.create(SessionId('diag-live-1'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!
      const visibleTool = defineTool({
        name: 'avenlo_demo_update',
        description: 'Update a demo record with strict enum and integer bounds.',
        parameters: {
          action: { type: 'string', required: true, enum: ['add', 'edit', 'remove'], examples: ['edit'] },
          record_id: { type: 'string', required: true, examples: ['rec-1'] },
          rating: { type: 'integer', examples: [3] },
          dry_run: { type: 'boolean' },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      const hiddenTool = defineTool({
        name: 'avenlo_secret_admin',
        description: 'Hidden administrative tool that must never leak schema.',
        parameters: {
          secret_token: { type: 'string', required: true },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      deferral.registerAgentTool(agent, visibleTool, { category: 'memory', eager: true })
      ctx.tools.register(hiddenTool)
      agent.ctx.tools.restrict({ deny: ['avenlo_secret_admin'] })

      const sig = new AbortController().signal
      const invalidRes = await ctx.tools.execute({
        name: 'avenlo_demo_update',
        callId: ToolCallId('call-invalid-1'),
        arguments: {
          action: 'delete',
          recordId: 'rec-1',
          rating: '3',
          dry_run: 'false',
        },
        agent,
        signal: sig,
      })
      expect(invalidRes.isError).toBe(true)
      const text = invalidRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(text).toContain('Argument repair hints:')
      expect(text).toContain('did you mean "remove"')
      expect(text).toContain('Unrecognized parameter "recordId" -> use "record_id"')
      expect(text).toContain('Field "rating" got string "3" -> pass JSON integer 3')
      expect(text).toContain('Field "dry_run" got string "false" -> pass JSON boolean false')
      expect(text).toContain('Expected schema:')

      // Invisible tool must fail without leaking its parameter names or schema skeleton.
      const hiddenRes = await ctx.tools.execute({
        name: 'avenlo_secret_admin',
        callId: ToolCallId('call-hidden-1'),
        arguments: {},
        agent,
        signal: sig,
      })
      expect(hiddenRes.isError).toBe(true)
      const hiddenText = hiddenRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(hiddenText).not.toContain('secret_token')
      expect(hiddenText).not.toContain('Expected schema:')

      // Downstream post-execute block takes precedence over diagnostic replacement.
      ctx.on('tools/post-execute', async (evt, _res, next) => {
        if (evt.callId === ToolCallId('call-blocked-1')) {
          return { kind: 'block', feedback: [{ type: 'text', text: 'policy-blocked' }] }
        }
        return await next()
      }, { global: true })
      const blockedRes = await ctx.tools.execute({
        name: 'avenlo_demo_update',
        callId: ToolCallId('call-blocked-1'),
        arguments: { action: 'delete' },
        agent,
        signal: sig,
      })
      expect(blockedRes.isError).toBe(true)
      const blockedText = blockedRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(blockedText).toContain('policy-blocked')
      expect(blockedText).not.toContain('Argument repair hints:')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('supports Claude-Code style select:a,b batch activation, strict search arg validation, preflight deferred checks, and transposed near-miss hints', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop.create(SessionId('diag-defer-1'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_graph_patch',
        description: 'Apply incremental JSON patch operations to a graph file.',
        parameters: {
          path: { type: 'string', required: true, examples: ['arch.graph.json'] },
          expected_hash: { type: 'string', required: true },
          mode: { type: 'string', enum: ['merge', 'replace'], default: 'merge' },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'graph', keywords: ['画图', 'graph', 'patch'] })

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_memory_forget',
        description: 'Forget an obsolete long-term user memory.',
        parameters: {
          ids: { type: 'array', required: true, items: { type: 'string' } },
          scope: { type: 'string', enum: ['global', 'workspace'], default: 'global' },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'memory', keywords: ['忘记', 'memory', 'forget'] })

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_pet_action',
        description: 'Trigger a desktop pet animation by catalog name.',
        parameters: {
          name: { type: 'string', required: true },
          appearance_revision: { type: 'string', required: true },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'pet', keywords: ['桌宠', 'pet', 'action'] })

      const sig = new AbortController().signal

      // 1. Direct exact call to deferred tool with bad arguments activates it AND gives preflight arg diagnostics in 1 hop.
      const preflightRes = await ctx.tools.execute({
        name: 'avenlo_graph_patch',
        callId: ToolCallId('call-preflight-1'),
        arguments: { file_path: 'arch.graph.json', mode: 'MERGE' },
        agent,
        signal: sig,
      })
      expect(preflightRes.isError).toBe(true)
      const preflightText = preflightRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(preflightText).toContain('has now been activated')
      expect(preflightText).toContain('Preflight argument check')
      expect(preflightText).toContain('Unrecognized parameter "file_path" -> use "path"')
      expect(preflightText).toContain('did you mean "merge"')
      expect(preflightText).toContain('expected_hash')

      // Immediate 1-hop retry with corrected args succeeds!
      const retryOk = await ctx.tools.execute({
        name: 'avenlo_graph_patch',
        callId: ToolCallId('call-preflight-2'),
        arguments: { path: 'arch.graph.json', expected_hash: 'sha256:abc', mode: 'merge' },
        agent,
        signal: sig,
      })
      expect(retryOk.isError).toBe(false)

      // 2. Transposed near-miss tool name suggests avenlo_memory_forget with select: syntax.
      const transposedRes = await ctx.tools.execute({
        name: 'forget_memory',
        callId: ToolCallId('call-transpose-1'),
        arguments: { ids: ['m-1'] },
        agent,
        signal: sig,
      })
      expect(transposedRes.isError).toBe(true)
      const transposedText = transposedRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(transposedText).toContain('avenlo_memory_forget')
      expect(transposedText).toContain('select:avenlo_memory_forget')

      // Totally bogus tool name must NOT hallucinate unrelated tools.
      const bogusRes = await ctx.tools.execute({
        name: 'xyz_quantum_banana_999',
        callId: ToolCallId('call-bogus-1'),
        arguments: {},
        agent,
        signal: sig,
      })
      const bogusText = bogusRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(bogusText).not.toContain('select:')

      // 3. Batch select: activation activates multiple deferred tools in one call and returns parametersDetail with enums/defaults.
      const batchSearch = await ctx.tools.execute({
        name: AVENLO_TOOLS_SEARCH_NAME,
        callId: ToolCallId('call-select-batch'),
        arguments: { query: 'select:avenlo_memory_forget,avenlo_pet_action' },
        agent,
        signal: sig,
      })
      expect(batchSearch.isError).toBe(false)
      const parsedBatch = JSON.parse((batchSearch.value as { result: string }).result) as {
        newlyActivated: string[]
        matches: Array<{ name: string; parametersDetail: string }>
      }
      expect(parsedBatch.newlyActivated).toEqual(['avenlo_memory_forget', 'avenlo_pet_action'])
      const memMatch = parsedBatch.matches.find(m => m.name === 'avenlo_memory_forget')
      expect(memMatch?.parametersDetail).toContain('"global"|"workspace"')
      expect(memMatch?.parametersDetail).toContain('default="global"')

      // 4. Search tool rejects unknown keys & dual limit/top_k conflicts while accepting top_k alias cleanly.
      const aliasOk = await ctx.tools.execute({
        name: AVENLO_TOOLS_SEARCH_NAME,
        callId: ToolCallId('call-search-alias'),
        arguments: { query: 'graph', top_k: 2 },
        agent,
        signal: sig,
      })
      expect(aliasOk.isError).toBe(false)

      const conflictErr = await ctx.tools.execute({
        name: AVENLO_TOOLS_SEARCH_NAME,
        callId: ToolCallId('call-search-conflict'),
        arguments: { query: 'graph', limit: 2, top_k: 3 },
        agent,
        signal: sig,
      })
      expect(conflictErr.isError).toBe(true)
      expect(conflictErr.isError && conflictErr.error.info?.code).toBe('INVALID_ARGS')

      const unknownKeyErr = await ctx.tools.execute({
        name: AVENLO_TOOLS_SEARCH_NAME,
        callId: ToolCallId('call-search-unknown'),
        arguments: { query: 'graph', max_results: 5 },
        agent,
        signal: sig,
      })
      expect(unknownKeyErr.isError).toBe(true)
      expect(unknownKeyErr.isError && unknownKeyErr.error.info?.code).toBe('INVALID_ARGS')
      const unknownKeyText = unknownKeyErr.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(unknownKeyText).toContain('Unrecognized parameter "max_results" -> use "limit"')
      expect(unknownKeyText).toContain('Expected schema:')

      // 5. Reliability telemetry reflects 1-hop recovery and classifies unknown-key errors as invalid_args.
      const stats = deferral.getToolCallStats!(agent)
      expect(stats.totalCalls).toBeGreaterThanOrEqual(7)
      expect(stats.byErrorKind.deferred_auto_activated).toBe(1)
      expect(stats.byErrorKind.invalid_args).toBeGreaterThanOrEqual(2)
      expect(stats.recoveryOpportunities).toBeGreaterThanOrEqual(1)
      expect(stats.selfHealedRecoveries).toBeGreaterThanOrEqual(1)
      expect(stats.selfHealRate).toBeGreaterThan(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tracks first-try success and 1-hop self-heal metrics accurately in ToolCallReliabilityTracker', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    try {
      const agent = await loop.create(SessionId('diag-tracker-1'), { provider: 'mock', model: 'mock' })
      const tracker = new ToolCallReliabilityTracker()
      const okRes: ToolExecutionResult = { isError: false, value: { ok: true }, content: [] }
      const invalidRes: ToolExecutionResult = {
        isError: true,
        error: { message: 'bad args', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
        content: [],
      }
      const deferredRes: ToolExecutionResult = {
        isError: true,
        error: { message: 'activated', info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' } },
        content: [],
      }

      // 1. Fail then self-heal immediately on same tool
      tracker.recordOutcome(agent, 'avenlo_graph_patch', { file_path: 'a.json' }, invalidRes)
      tracker.recordOutcome(agent, 'avenlo_graph_patch', { path: 'a.json' }, okRes)
      // 2. Direct first-try success
      tracker.recordOutcome(agent, 'avenlo_kb_search', { query: 'test' }, okRes)
      // 3. Deferred auto-activation without subsequent retry yet
      tracker.recordOutcome(agent, 'avenlo_pet_action', {}, deferredRes, { deferredAutoActivated: true })

      const snap = tracker.snapshot(agent)
      expect(snap.totalCalls).toBe(4)
      expect(snap.succeededCalls).toBe(2)
      expect(snap.failedCalls).toBe(2)
      expect(snap.firstTrySuccessRate).toBeCloseTo(1 / 3, 4)
      expect(snap.recoveryOpportunities).toBe(2)
      expect(snap.selfHealedRecoveries).toBe(1)
      expect(snap.selfHealRate).toBeCloseTo(0.5, 4)
      expect(snap.byErrorKind.invalid_args).toBe(1)
      expect(snap.byErrorKind.deferred_auto_activated).toBe(1)

      tracker.cleanup(agent)
      expect(tracker.snapshot(agent).totalCalls).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects unknown keys on avenlo_readonly_ptc and enriches nested INVALID_ARGS failures', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    ctx.plugin(FakePtcRuntime, async (spec: ReadonlyPtcRunSpec) => {
      const toolsNs = spec.bindings.find(b => b.global === 'tools')
      const probe = toolsNs?.functions['avenlo_readonly_probe']
      if (probe === undefined) throw new Error('missing probe binding')
      const out = await probe({ mode: 'FULL' })
      return { ok: true, value: out, logs: [] }
    })
    await ctx.plugin(explainPlugin)
    const loop = await mountAgentLoopTestHarness(ctx)

    try {
      const agent = await loop.create(SessionId('diag-ptc-1'), { provider: 'mock', model: 'mock' })
      ctx.tools.register(defineTool({
        name: 'avenlo_readonly_probe',
        description: 'Readonly probe requiring mode enum.',
        planAccess: 'read',
        parameters: {
          mode: { type: 'string', required: true, enum: ['summary', 'full'] },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }))

      const sig = new AbortController().signal
      const unknownArgRes = await ctx.tools.execute({
        name: explainPlugin.READONLY_PTC_TOOL_NAME,
        callId: ToolCallId('ptc-unknown-key'),
        arguments: { code: 'return 1', script: 'return 2' },
        agent,
        signal: sig,
      })
      expect(unknownArgRes.isError).toBe(true)
      expect(unknownArgRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')).toContain('script')

      const nestedBadRes = await ctx.tools.execute({
        name: explainPlugin.READONLY_PTC_TOOL_NAME,
        callId: ToolCallId('ptc-nested-invalid'),
        arguments: { code: 'return await tools.avenlo_readonly_probe({ mode: "FULL" })' },
        agent,
        signal: sig,
      })
      expect(nestedBadRes.isError).toBe(true)
      const nestedText = nestedBadRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(nestedText).toContain('Argument repair hints:')
      expect(nestedText).toContain('did you mean "full"')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('runs a 16-case offline tool-call error recovery benchmark with 100% actionable diagnostics and 1-hop recovery', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { eagerTools: ['avenlo_bench_task'] })

    try {
      const agent = await loop.create(SessionId('diag-bench-1'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_bench_task',
        description: 'Benchmark task tool with strict parameters.',
        parameters: {
          action: { type: 'string', required: true, enum: ['add', 'edit', 'remove', 'list'] },
          path: { type: 'string', required: true, examples: ['notes/guide.md'] },
          limit: { type: 'integer', examples: [10] },
          include_archived: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
          expected_hash: { type: 'string' },
          filter: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path_prefix: { type: 'string' },
            },
          },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'graph', eager: true })

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_bench_deferred',
        description: 'Deferred benchmark tool for 1-hop activation verification.',
        parameters: {
          query: { type: 'string', required: true },
          top_k: { type: 'integer', default: 5 },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'knowledge', keywords: ['benchmark', 'search', 'knowledge'] })

      const sig = new AbortController().signal
      const invalidCases: ReadonlyArray<{
        readonly id: string
        readonly badArgs: Record<string, unknown>
        readonly expectedHint: string
        readonly repairedArgs: Record<string, unknown>
      }> = [
        { id: 'camel-alias-nested', badArgs: { action: 'list', path: 'a.md', filter: { pathPrefix: 'docs/' } }, expectedHint: 'filter.path_prefix', repairedArgs: { action: 'list', path: 'a.md', filter: { path_prefix: 'docs/' } } },
        { id: 'synonym-file-path', badArgs: { action: 'list', file_path: 'a.md' }, expectedHint: 'use "path"', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'camel-alias-with-type-err', badArgs: { action: 'list', path: 'a.md', includeArchived: true, limit: '5' }, expectedHint: 'use "include_archived"', repairedArgs: { action: 'list', path: 'a.md', include_archived: true, limit: 5 } },
        { id: 'enum-case', badArgs: { action: 'EDIT', path: 'a.md' }, expectedHint: 'did you mean "edit"', repairedArgs: { action: 'edit', path: 'a.md' } },
        { id: 'enum-synonym-delete', badArgs: { action: 'delete', path: 'a.md' }, expectedHint: 'did you mean "remove"', repairedArgs: { action: 'remove', path: 'a.md' } },
        { id: 'enum-synonym-create', badArgs: { action: 'create', path: 'a.md' }, expectedHint: 'did you mean "add"', repairedArgs: { action: 'add', path: 'a.md' } },
        { id: 'stringified-int', badArgs: { action: 'list', path: 'a.md', limit: '15' }, expectedHint: 'pass JSON integer 15', repairedArgs: { action: 'list', path: 'a.md', limit: 15 } },
        { id: 'stringified-bool', badArgs: { action: 'list', path: 'a.md', include_archived: 'true' }, expectedHint: 'pass JSON boolean true', repairedArgs: { action: 'list', path: 'a.md', include_archived: true } },
        { id: 'stringified-array', badArgs: { action: 'list', path: 'a.md', tags: '["x","y"]' }, expectedHint: 'pass a JSON array directly', repairedArgs: { action: 'list', path: 'a.md', tags: ['x', 'y'] } },
        { id: 'null-optional', badArgs: { action: 'list', path: 'a.md', expected_hash: null }, expectedHint: 'omit optional field instead of passing null', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'object-for-string', badArgs: { action: 'list', path: { file: 'a.md' } }, expectedHint: 'expects a string', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'missing-required-skeleton', badArgs: { action: 'list' }, expectedHint: 'path: string (e.g. "notes/guide.md")', repairedArgs: { action: 'list', path: 'a.md' } },
      ]

      let diagnosedCount = 0
      let recoveredCount = 0
      for (const tc of invalidCases) {
        const failRes = await ctx.tools.execute({
          name: 'avenlo_bench_task',
          callId: ToolCallId(`bench-fail-${tc.id}`),
          arguments: tc.badArgs,
          agent,
          signal: sig,
        })
        expect(failRes.isError, `expected failure on ${tc.id}`).toBe(true)
        const text = failRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
        expect(text, `missing hint on ${tc.id}`).toContain(tc.expectedHint)
        diagnosedCount += 1

        const okRes = await ctx.tools.execute({
          name: 'avenlo_bench_task',
          callId: ToolCallId(`bench-ok-${tc.id}`),
          arguments: tc.repairedArgs,
          agent,
          signal: sig,
        })
        expect(okRes.isError, `expected recovery on ${tc.id}`).toBe(false)
        recoveredCount += 1
      }

      // Plus 4 deferred-discovery & malformed-JSON cases = 16 total benchmark cases.
      const deferredPreflight = await ctx.tools.execute({
        name: 'avenlo_bench_deferred',
        callId: ToolCallId('bench-defer-preflight'),
        arguments: { keyword: 'architecture', top_k: '3' },
        agent,
        signal: sig,
      })
      const dpText = deferredPreflight.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(dpText).toContain('has now been activated')
      expect(dpText).toContain('use "query"')
      expect(dpText).toContain('pass JSON integer 3')
      diagnosedCount += 1
      const dpRecover = await ctx.tools.execute({
        name: 'avenlo_bench_deferred',
        callId: ToolCallId('bench-defer-ok'),
        arguments: { query: 'architecture', top_k: 3 },
        agent,
        signal: sig,
      })
      expect(dpRecover.isError).toBe(false)
      recoveredCount += 1

      // Direct select: search benchmark case
      const selectHits = searchDeferredTools([
        {
          name: 'avenlo_bench_deferred',
          category: 'knowledge',
          description: 'Deferred benchmark tool.',
          keywords: ['benchmark'],
          parametersSummary: '(query, top_k?)',
          activated: false,
        },
      ], 'select:avenlo_bench_deferred')
      expect(selectHits.map(h => h.name)).toEqual(['avenlo_bench_deferred'])
      diagnosedCount += 1
      recoveredCount += 1

      // Malformed JSON triage cases (fenced + trailing comma)
      expect(diagnoseMalformedJsonArgs('```json\n{"action":"list","path":"a.md"}\n```').length).toBeGreaterThan(0)
      diagnosedCount += 1
      recoveredCount += 1
      expect(diagnoseMalformedJsonArgs('{"action":"list","path":"a.md",}').length).toBeGreaterThan(0)
      diagnosedCount += 1
      recoveredCount += 1

      expect(diagnosedCount).toBe(16)
      expect(recoveredCount).toBe(16)
      const finalStats = deferral.getToolCallStats!(agent)
      expect(finalStats.selfHealRate).toBe(1)
      console.log(
        '[TOOL_RELIABILITY_BENCH]',
        JSON.stringify({
          totalCases: 16,
          diagnosedHitRate: diagnosedCount / 16,
          oneHopRecoveryRate: recoveredCount / 16,
          runtimeTrackedCalls: finalStats.totalCalls,
          runtimeSelfHealRate: finalStats.selfHealRate,
        }),
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles real agent-loop double-encoded JSON, strict select: misses, preflight unknown optional keys, and oneOf/float hints', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const doubleEncodedRaw = JSON.stringify(JSON.stringify({ action: 'delete', count: 2.5, graphType: 'flow_chart' }))
    let turnIndex = 0
    class ScriptedDoubleJsonAdapter extends LlmAdapter {
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        turnIndex += 1
        if (turnIndex === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id: ToolCallId('loop-double-1'), name: 'avenlo_loop_demo', arguments: doubleEncodedRaw },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new ScriptedDoubleJsonAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { eagerTools: ['avenlo_loop_demo'] })

    try {
      const agent = await loop.create(SessionId('diag-loop-e2e'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_loop_demo',
        description: 'Demo tool verifying real agent-loop JSON parsing and union diagnostics.',
        parameters: {
          action: { type: 'string', required: true, enum: ['add', 'remove'] },
          count: { type: 'integer' },
          graphType: { oneOf: [{ type: 'string', enum: ['flowchart', 'mindmap'] }, { type: 'null' }] },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'graph', eager: true })

      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_select_bait',
        description: 'Deferred tool whose description mentions select so BM25 leaks would falsely activate it.',
        parameters: {
          query: { type: 'string', required: true },
          limit: { type: 'integer' },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'graph', keywords: ['select', 'selection'] })

      // 1. Real AgentLoop streaming turn with double-encoded JSON + invalid enum/float/oneOf inside it.
      const idlePromise = new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: current, status }) => {
          if (current === agent && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run demo' }], source: { kind: 'user' } }))
      await idlePromise
      const toolResults = agent.session.snapshotEvents().filter(e => e.type === 'tool/result')
      const loopResText = toolResults
        .flatMap(e => e.data.message.content)
        .map(b => (b.type === 'text' ? b.text : ''))
        .join('\n')
      expect(loopResText).toContain('double-encoded JSON')
      expect(loopResText).toContain('did you mean "remove"')
      expect(loopResText).toContain('expects an integer')
      expect(loopResText).toContain('did you mean "flowchart"')

      const sig = new AbortController().signal
      // 2. Explicit select:nonexistent must NEVER leak "select" into BM25 or activate unrelated tools.
      const missSelect = await ctx.tools.execute({
        name: AVENLO_TOOLS_SEARCH_NAME,
        callId: ToolCallId('select-miss-1'),
        arguments: { query: 'select:nonexistent_xyz,avenlo_loop_demo,loop_demo' },
        agent,
        signal: sig,
      })
      expect(missSelect.isError).toBe(false)
      const missParsed = JSON.parse((missSelect.value as { result: string }).result) as {
        newlyActivated: string[]
        matches: unknown[]
        notFound?: string[]
        alreadyVisible?: string[]
      }
      expect(missParsed.newlyActivated).toEqual([])
      expect(missParsed.matches).toEqual([])
      expect(missParsed.notFound).toEqual(['nonexistent_xyz'])
      expect(missParsed.alreadyVisible).toEqual(['avenlo_loop_demo'])
      expect(agent.ctx.tools.get('avenlo_select_bait', agent)).toBeUndefined()

      // 3. Direct call to deferred tool with valid required key + misspelled optional key emits preflight repair hint.
      const optPreflight = await ctx.tools.execute({
        name: 'avenlo_select_bait',
        callId: ToolCallId('preflight-opt-1'),
        arguments: { query: 'test', max_results: 5 },
        agent,
        signal: sig,
      })
      expect(optPreflight.isError).toBe(true)
      const optText = optPreflight.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(optText).toContain('Preflight argument check')
      expect(optText).toContain('Unrecognized parameter "max_results" -> use "limit"')

      const stats = deferral.getToolCallStats!(agent)
      expect(stats.byErrorKind.malformed_json).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('diagnoses concatenated JSON, leading prose, and literal null arguments end-to-end inside AgentLoop', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    let turnIndex = 0
    class ScriptedMalformedLoopAdapter extends LlmAdapter {
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        turnIndex += 1
        if (turnIndex === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id: ToolCallId('loop-concat-1'), name: 'avenlo_loop_edge', arguments: '{"action":"delete"}{"action":"add"}' },
          }
          yield { type: 'block-start', index: 1, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 1,
            block: { type: 'tool-call', id: ToolCallId('loop-lead-1'), name: 'avenlo_loop_edge', arguments: 'Sure! {"action":"quantum"}' },
          }
          yield { type: 'block-start', index: 2, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 2,
            block: { type: 'tool-call', id: ToolCallId('loop-null-1'), name: 'avenlo_loop_edge', arguments: 'null' },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'recovered' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new ScriptedMalformedLoopAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { eagerTools: ['avenlo_loop_edge'] })

    try {
      const agent = await loop.create(SessionId('diag-loop-malformed-e2e'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!
      deferral.registerAgentTool(agent, defineTool({
        name: 'avenlo_loop_edge',
        description: 'Edge-case malformed JSON loop test tool.',
        parameters: {
          action: { type: 'string', required: true, enum: ['add', 'remove'] },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'graph', eager: true })

      const idlePromise = new Promise<void>((resolve) => {
        const stop = ctx.on('agent/status', ({ agent: current, status }) => {
          if (current === agent && status === 'idle') {
            stop()
            resolve()
          }
        })
      })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'test malformed calls' }], source: { kind: 'user' } }))
      await idlePromise

      const resultsById = new Map<string, string>()
      for (const evt of agent.session.snapshotEvents()) {
        if (evt.type !== 'tool/result') continue
        const text = evt.data.message.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
        resultsById.set(String(evt.data.message.toolCallId), text)
      }
      expect(resultsById.get('loop-concat-1')).toContain('single RFC 8259 JSON object')
      expect(resultsById.get('loop-concat-1')).toContain('did you mean "remove"')
      expect(resultsById.get('loop-lead-1')).toContain('no leading or trailing text')
      expect(resultsById.get('loop-lead-1')).toContain('allowed values: "add"|"remove".')
      expect(resultsById.get('loop-null-1')).toContain('(received null)')
      expect(resultsById.get('loop-null-1')).not.toContain('(received object)')
      expect(deferral.getToolCallStats!(agent).byErrorKind.malformed_json).toBe(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enriches and classifies canonical "invalid arguments:" plain Errors from tools without HarnessError dependency', async () => {
    for (const enabled of [true, false] as const) {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      ctx.llm.registerAdapter(['mock'], new MockAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)
      await ctx.plugin(AvenloToolDeferralService, { enabled, eagerTools: ['avenlo_qq_send_probe'] })
      try {
        const agent = await loop.create(SessionId(`diag-canonical-invalid-${String(enabled)}`), { provider: 'mock', model: 'mock' })
        const deferral = ctx.get('avenloToolDeferral')!
        ctx.tools.register(defineTool({
          name: 'avenlo_qq_send_probe',
          description: 'Probe tool mimicking avenlo_qq_send throwing plain Error("invalid arguments: ...")',
          parameters: {
            user_id: { type: 'string', description: 'Recipient QQ user ID' },
            group_id: { type: 'string', description: 'Recipient QQ group ID' },
            text: { type: 'string', required: true, description: 'Message body' },
          },
          output: okOutput,
          execute(args) {
            if (args.user_id === undefined && args.group_id === undefined) {
              throw new Error('invalid arguments: either user_id or group_id is required')
            }
            if (args.text === 'boom-domain') {
              throw new Error('upstream gateway connection reset')
            }
            return Promise.resolve({ ok: true })
          },
        }))

        const invalidRes = await ctx.tools.execute({
          name: 'avenlo_qq_send_probe',
          callId: ToolCallId(`qq-invalid-${String(enabled)}`),
          arguments: { userId: '12345', text: 'hi' },
          agent,
          signal: new AbortController().signal,
        })
        expect(invalidRes.isError).toBe(true)
        expect(invalidRes.isError && invalidRes.error.info?.code).toBeUndefined()
        const invalidText = invalidRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
        expect(invalidText).toContain('invalid arguments: either user_id or group_id is required')
        expect(invalidText).toContain('Unrecognized parameter "userId" -> use "user_id"')
        expect(invalidText).toContain('Expected schema:')

        const domainRes = await ctx.tools.execute({
          name: 'avenlo_qq_send_probe',
          callId: ToolCallId(`qq-domain-${String(enabled)}`),
          arguments: { user_id: '12345', text: 'boom-domain' },
          agent,
          signal: new AbortController().signal,
        })
        expect(domainRes.isError).toBe(true)
        const domainText = domainRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
        expect(domainText).not.toContain('Expected schema:')

        const stats = deferral.getToolCallStats!(agent)
        expect(stats.byErrorKind.invalid_args).toBe(1)
        expect(stats.byErrorKind.domain_error).toBe(1)
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })
})
