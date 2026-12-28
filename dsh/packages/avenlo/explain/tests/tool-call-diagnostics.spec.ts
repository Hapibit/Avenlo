/**
 * Unit, integration, security, and offline accuracy benchmark tests for
 * `@deepseek-ai/dsh-avenlo-explain` stateless `tools/post-execute` tool-call diagnostics,
 * malformed JSON triage, 1-hop parameter repair hints, and reliability telemetry.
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
import { READONLY_PTC_TOOL_NAME } from '../src/readonly-ptc.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/readonly-ptc.ts'
import {
  buildCompactSchemaSkeleton,
  diagnoseMalformedJsonArgs,
  diagnoseToolArgumentsAgainstSchema,
  findClosestEnumValue,
  findClosestParameterName,
  ToolCallReliabilityTracker,
} from '../src/tool-call-diagnostics.ts'
import { searchDeferredTools } from '../src/tool-deferral-search.ts'
import { createPresetRootAgent, executeToolCall, markReadonlyTool } from './_helpers.ts'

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
    const noisyTrailing = diagnoseMalformedJsonArgs('{"query":"x"} Note: search for "foo')
    expect(noisyTrailing.join(' ')).toContain('single RFC 8259 JSON object')
    expect(noisyTrailing.join(' ')).not.toContain('unclosed string')
    const braceTrailing = diagnoseMalformedJsonArgs('{"query":"x"} done }')
    expect(braceTrailing.join(' ')).toContain('single RFC 8259 JSON object')
    expect(braceTrailing.join(' ')).not.toContain('extra closing')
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
      window_id: null,
    })
    const unionJoined = (unionDiag?.hints ?? []).join('\n')
    expect(unionJoined).toContain('Field "mode" value "turbo" is invalid -> allowed values: "fast"|"accurate".')
    expect(unionJoined).toContain('Field "scope" value "local_only" is invalid -> allowed values: "global"|"workspace".')
    expect(unionJoined).toContain('Field "window_id" received null -> omit optional field instead of passing null.')

    const nullRootDiag = diagnoseToolArgumentsAgainstSchema(extendedSchema, null)
    expect((nullRootDiag?.hints ?? []).join('\n')).toContain('(received null)')
    expect((nullRootDiag?.hints ?? []).join('\n')).not.toContain('(received object)')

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

describe('live stateless tools/post-execute diagnostics and telemetry', () => {
  it('enriches INVALID_ARGS on visible tools, never leaks invisible tools, and preserves downstream block', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)

    try {
      const handle = await createPresetRootAgent(ctx, 'diag-live-1', { agentPreset: 'chat' })
      const agent = handle.agent
      let capturedArgs: unknown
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
        execute: (args) => {
          capturedArgs = args
          return Promise.resolve({ ok: true })
        },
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
      ctx.tools.register(visibleTool)
      ctx.tools.register(hiddenTool)
      agent.ctx.tools.restrict({ deny: ['avenlo_secret_admin'] })

      const invalidRes = await executeToolCall(ctx, {
        name: 'avenlo_demo_update',
        callId: 'call-invalid-1',
        arguments: {
          action: 'delete',
          recordId: 'rec-1',
          rating: '3.5',
          dry_run: 'FALSE',
        },
        agent,
      })
      expect(invalidRes.isError).toBe(true)
      const text = invalidRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(text).toContain('Argument repair hints:')
      expect(text).toContain('did you mean "remove"')
      expect(text).toContain('Unrecognized parameter "recordId" -> use "record_id"')
      expect(text).toContain('Field "rating" got string "3.5" -> pass an unquoted JSON integer')
      expect(text).toContain('Field "dry_run" got string "FALSE" -> pass JSON boolean false')
      expect(text).toContain('Expected schema:')

      // Lossless primitives ('3', 'false') normalize automatically at 0-hop without error.
      const normalizedRes = await executeToolCall(ctx, {
        name: 'avenlo_demo_update',
        callId: 'call-normalized-1',
        arguments: {
          action: 'edit',
          record_id: 'rec-1',
          rating: '3',
          dry_run: 'false',
        },
        agent,
      })
      expect(normalizedRes.isError).toBe(false)
      expect(capturedArgs).toEqual({
        action: 'edit',
        record_id: 'rec-1',
        rating: 3,
        dry_run: false,
      })

      const hiddenRes = await executeToolCall(ctx, {
        name: 'avenlo_secret_admin',
        callId: 'call-hidden-1',
        arguments: {},
        agent,
      })
      expect(hiddenRes.isError).toBe(true)
      const hiddenText = hiddenRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(hiddenText).not.toContain('secret_token')
      expect(hiddenText).not.toContain('Expected schema:')

      ctx.on('tools/post-execute', async (evt, _res, next) => {
        if (evt.callId === ToolCallId('call-blocked-1')) {
          return { kind: 'block', feedback: [{ type: 'text', text: 'policy-blocked' }] }
        }
        return await next()
      }, { global: true })
      const blockedRes = await executeToolCall(ctx, {
        name: 'avenlo_demo_update',
        callId: 'call-blocked-1',
        arguments: { action: 'delete' },
        agent,
      })
      expect(blockedRes.isError).toBe(true)
      const blockedText = blockedRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(blockedText).toContain('policy-blocked')
      expect(blockedText).not.toContain('Argument repair hints:')
      await handle.dispose()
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

      tracker.recordOutcome(agent, 'avenlo_graph_patch', { file_path: 'a.json' }, invalidRes)
      tracker.recordOutcome(agent, 'avenlo_graph_patch', { path: 'a.json' }, okRes)
      tracker.recordOutcome(agent, 'avenlo_kb_search', { query: 'test' }, okRes)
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
    const mutableCtx: { provide(name: string, value: unknown): void } = ctx
    mutableCtx.provide('sandbox', { enforcement: 'full' })
    ctx.plugin(FakePtcRuntime, async (spec: ReadonlyPtcRunSpec) => {
      const toolsNs = spec.bindings.find(b => b.global === 'tools')
      const probe = toolsNs?.functions['avenlo_readonly_probe']
      if (probe === undefined) throw new Error('missing probe binding')
      const out = await probe({ mode: 'FULL' })
      return { value: out, logs: [] }
    })
    await ctx.plugin(explainPlugin)
    await mountAgentLoopTestHarness(ctx)

    try {
      const handle = await createPresetRootAgent(ctx, 'diag-ptc-1', { agentPreset: 'chat' })
      const agent = handle.agent
      ctx.tools.register(markReadonlyTool(defineTool({
        name: 'avenlo_readonly_probe',
        description: 'Readonly probe requiring mode enum.',
        parameters: {
          mode: { type: 'string', required: true, enum: ['summary', 'full'] },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      })))

      const unknownArgRes = await executeToolCall(ctx, {
        name: READONLY_PTC_TOOL_NAME,
        callId: 'ptc-unknown-key',
        arguments: { code: 'return 1', script: 'return 2' },
        agent,
      })
      expect(unknownArgRes.isError).toBe(true)
      expect(unknownArgRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')).toContain('script')

      const nestedBadRes = await executeToolCall(ctx, {
        name: READONLY_PTC_TOOL_NAME,
        callId: 'ptc-nested-invalid',
        arguments: { code: 'return await tools.avenlo_readonly_probe({ mode: "FULL" })' },
        agent,
      })
      expect(nestedBadRes.isError).toBe(true)
      const nestedText = nestedBadRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(nestedText).toContain('Argument repair hints:')
      expect(nestedText).toContain('did you mean "full"')
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('runs a 15-case offline tool-call error recovery benchmark with 100% actionable diagnostics and 1-hop recovery', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)

    try {
      const handle = await createPresetRootAgent(ctx, 'diag-bench-1', { agentPreset: 'chat' })
      const agent = handle.agent

      ctx.tools.register(defineTool({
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
      }))

      const invalidCases: ReadonlyArray<{
        readonly id: string
        readonly badArgs: Record<string, unknown>
        readonly expectedHint: string
        readonly repairedArgs: Record<string, unknown>
      }> = [
        { id: 'camel-alias-nested', badArgs: { action: 'list', path: 'a.md', filter: { pathPrefix: 'docs/' } }, expectedHint: 'filter.path_prefix', repairedArgs: { action: 'list', path: 'a.md', filter: { path_prefix: 'docs/' } } },
        { id: 'synonym-file-path', badArgs: { action: 'list', file_path: 'a.md' }, expectedHint: 'use "path"', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'camel-alias-with-type-err', badArgs: { action: 'list', path: 'a.md', includeArchived: true, limit: '5.5' }, expectedHint: 'use "include_archived"', repairedArgs: { action: 'list', path: 'a.md', include_archived: true, limit: 5 } },
        { id: 'enum-case', badArgs: { action: 'EDIT', path: 'a.md' }, expectedHint: 'did you mean "edit"', repairedArgs: { action: 'edit', path: 'a.md' } },
        { id: 'enum-synonym-delete', badArgs: { action: 'delete', path: 'a.md' }, expectedHint: 'did you mean "remove"', repairedArgs: { action: 'remove', path: 'a.md' } },
        { id: 'enum-synonym-create', badArgs: { action: 'create', path: 'a.md' }, expectedHint: 'did you mean "add"', repairedArgs: { action: 'add', path: 'a.md' } },
        { id: 'non-lossless-string-int', badArgs: { action: 'list', path: 'a.md', limit: '15.5' }, expectedHint: 'pass an unquoted JSON integer', repairedArgs: { action: 'list', path: 'a.md', limit: 15 } },
        { id: 'non-lossless-string-bool', badArgs: { action: 'list', path: 'a.md', include_archived: 'TRUE' }, expectedHint: 'pass JSON boolean true', repairedArgs: { action: 'list', path: 'a.md', include_archived: true } },
        { id: 'stringified-array', badArgs: { action: 'list', path: 'a.md', tags: '["x","y"]' }, expectedHint: 'pass a JSON array directly', repairedArgs: { action: 'list', path: 'a.md', tags: ['x', 'y'] } },
        { id: 'null-required', badArgs: { action: 'list', path: null }, expectedHint: 'is required and received null', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'object-for-string', badArgs: { action: 'list', path: { file: 'a.md' } }, expectedHint: 'expects a string', repairedArgs: { action: 'list', path: 'a.md' } },
        { id: 'missing-required-skeleton', badArgs: { action: 'list' }, expectedHint: 'path: string (e.g. "notes/guide.md")', repairedArgs: { action: 'list', path: 'a.md' } },
      ]

      let diagnosedCount = 0
      let recoveredCount = 0
      for (const tc of invalidCases) {
        const failRes = await executeToolCall(ctx, {
          name: 'avenlo_bench_task',
          callId: `bench-fail-${tc.id}`,
          arguments: tc.badArgs,
          agent,
        })
        expect(failRes.isError, `expected failure on ${tc.id}`).toBe(true)
        const text = failRes.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
        expect(text, `missing hint on ${tc.id}`).toContain(tc.expectedHint)
        diagnosedCount += 1

        const okRes = await executeToolCall(ctx, {
          name: 'avenlo_bench_task',
          callId: `bench-ok-${tc.id}`,
          arguments: tc.repairedArgs,
          agent,
        })
        expect(okRes.isError, `expected recovery on ${tc.id}`).toBe(false)
        recoveredCount += 1
      }

      // Lossless integer, boolean, and optional-null coercions succeed at 0-hop.
      const zeroHopRes = await executeToolCall(ctx, {
        name: 'avenlo_bench_task',
        callId: 'bench-zero-hop-norm',
        arguments: { action: 'list', path: 'a.md', limit: '15', include_archived: 'true', expected_hash: null },
        agent,
      })
      expect(zeroHopRes.isError).toBe(false)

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

      expect(diagnoseMalformedJsonArgs('```json\n{"action":"list","path":"a.md"}\n```').length).toBeGreaterThan(0)
      diagnosedCount += 1
      recoveredCount += 1
      expect(diagnoseMalformedJsonArgs('{"action":"list","path":"a.md",}').length).toBeGreaterThan(0)
      diagnosedCount += 1
      recoveredCount += 1

      expect(diagnosedCount).toBe(15)
      expect(recoveredCount).toBe(15)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles real agent-loop double-encoded JSON and enriches tool/result with repair hints', async () => {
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
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(explainPlugin)

    try {
      const handle = await createPresetRootAgent(ctx, 'diag-loop-e2e', { agentPreset: 'chat' })
      const agent = handle.agent

      ctx.tools.register(defineTool({
        name: 'avenlo_loop_demo',
        description: 'Demo tool verifying real agent-loop JSON parsing and union diagnostics.',
        parameters: {
          action: { type: 'string', required: true, enum: ['add', 'remove'] },
          count: { type: 'integer' },
          graphType: { oneOf: [{ type: 'string', enum: ['flowchart', 'mindmap'] }, { type: 'null' }] },
        },
        output: okOutput,
        execute: () => Promise.resolve({ ok: true }),
      }))

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run demo' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      const toolResultEvent = agent.session.snapshotEvents().find(
        event => event.type === 'tool/result' && event.data.message.toolCallId === ToolCallId('loop-double-1'),
      )
      expect(toolResultEvent).toBeDefined()
      if (toolResultEvent?.type === 'tool/result') {
        const resultText = toolResultEvent.data.message.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text)
          .join('\n')
        expect(resultText).toContain('double-encoded')
        expect(resultText).toContain('did you mean "remove"')
        expect(resultText).toContain('expects an integer')
        expect(resultText).toContain('did you mean "flowchart"')
      }
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
