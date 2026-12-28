import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, { type ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeModelToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime, {
  ToolNotFoundError,
  defineTool,
  type PreToolDecision,
  type ToolDefinition,
  type ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { normalizeToolArgs } from '../src/arg-normalize.ts'

const testSignal = new AbortController().signal

async function createPipelineContext(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(ApprovalService)
  return ctx
}

async function createFakeAgent(id: string): Promise<Agent> {
  const memCtx = new Context()
  onTestFinished(() => memCtx.fiber.dispose())
  await memCtx.plugin(MemorySessionDataService)
  const session: Session = await createUnpublishedSession(memCtx, { id: brandString<SessionId>(id) })
  session.append('turn/start', { turn: 1 })
  return { id: brandString<SessionId>(id), session } as Agent
}

describe('normalizeToolArgs', () => {
  const baseSchema = {
    type: 'object',
    properties: {
      reqText: { type: 'string' },
      optText: { type: 'string' },
      count: { type: 'integer' },
      ratio: { type: 'number' },
      enabled: { type: 'boolean' },
      explicitNull: { type: 'null' },
      unconstrained: {},
      nullableStr: { type: 'string', nullable: true },
      unionOneOf: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
      unionMultiTypeArray: { type: ['string', 'integer'] },
      unionAnyOf: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
      unionTypeArray: { type: ['integer', 'null'] },
      nested: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          tag: { type: 'string' },
        },
        required: ['limit'],
      },
      items: {
        type: 'array',
        items: { type: 'integer' },
      },
    },
    required: ['reqText'],
  }

  it('omits null on optional non-nullable single-type fields while preserving required, nullable, null, and union fields', () => {
    const input = {
      reqText: null,
      optText: null,
      count: null,
      explicitNull: null,
      unconstrained: null,
      nullableStr: null,
      unionOneOf: null,
      unionAnyOf: null,
      unionTypeArray: null,
      nested: { limit: null, tag: null },
    }
    const snapshot = structuredClone(input)
    const normalized = normalizeToolArgs(input, baseSchema)

    expect(input).toEqual(snapshot)
    expect(normalized).toEqual({
      reqText: null,
      explicitNull: null,
      unconstrained: null,
      nullableStr: null,
      unionOneOf: null,
      unionAnyOf: null,
      unionTypeArray: null,
      nested: { limit: null },
    })
  })

  it('coerces safe decimal integer strings and leaves invalid, padded, leading-zero, -0, and unsafe strings untouched', () => {
    expect(normalizeToolArgs({ count: '42' }, baseSchema)).toEqual({ count: 42 })
    expect(normalizeToolArgs({ count: '0' }, baseSchema)).toEqual({ count: 0 })
    expect(normalizeToolArgs({ count: '-17' }, baseSchema)).toEqual({ count: -17 })
    expect(normalizeToolArgs({ count: String(Number.MAX_SAFE_INTEGER) }, baseSchema)).toEqual({
      count: Number.MAX_SAFE_INTEGER,
    })

    for (const raw of ['01', '-01', '-0', ' 42', '42 ', '+42', '42.0', '42.5', '1e3', '', '9007199254740992']) {
      const input = { count: raw }
      const out = normalizeToolArgs(input, baseSchema)
      expect(out).toBe(input)
      expect((out as Record<string, unknown>)['count']).toBe(raw)
    }
  })

  it('coerces standard finite decimal number strings and rejects NaN, Infinity, -0, hex, padding, and underflow', () => {
    expect(normalizeToolArgs({ ratio: '3.14' }, baseSchema)).toEqual({ ratio: 3.14 })
    expect(normalizeToolArgs({ ratio: '-0.5' }, baseSchema)).toEqual({ ratio: -0.5 })
    expect(normalizeToolArgs({ ratio: '0' }, baseSchema)).toEqual({ ratio: 0 })
    expect(normalizeToolArgs({ ratio: '0.0' }, baseSchema)).toEqual({ ratio: 0 })
    expect(normalizeToolArgs({ ratio: '1.5e-2' }, baseSchema)).toEqual({ ratio: 0.015 })

    for (const raw of ['', ' ', ' 1.5', '1.5 ', 'NaN', 'Infinity', '-Infinity', '-0', '-0.0', '01', '0x10', '1e309', '1e-400']) {
      const input = { ratio: raw }
      const out = normalizeToolArgs(input, baseSchema)
      expect(out).toBe(input)
      expect((out as Record<string, unknown>)['ratio']).toBe(raw)
    }
  })

  it('coerces exact boolean strings only and skips ambiguous combinator/union fields', () => {
    expect(normalizeToolArgs({ enabled: 'true' }, baseSchema)).toEqual({ enabled: true })
    expect(normalizeToolArgs({ enabled: 'false' }, baseSchema)).toEqual({ enabled: false })
    expect(normalizeToolArgs({ items: ['1', '2', 'bad'] }, baseSchema)).toEqual({ items: [1, 2, 'bad'] })

    for (const raw of ['True', 'FALSE', '1', '0', ' true ']) {
      const input = { enabled: raw }
      expect(normalizeToolArgs(input, baseSchema)).toBe(input)
    }

    const ambiguousInput = { unionOneOf: '42', unionMultiTypeArray: '7' }
    expect(normalizeToolArgs(ambiguousInput, baseSchema)).toBe(ambiguousInput)
  })

  it('normalizes nullable single-type arrays while preserving explicit null and skipping multi-type arrays', () => {
    const schema = {
      type: 'object',
      properties: {
        intOrNull: { type: ['integer', 'null'] },
        numOrNull: { type: ['number', 'null'] },
        boolOrNull: { type: ['boolean', 'null'] },
        strOrNull: { type: ['string', 'null'] },
        objOrNull: {
          type: ['object', 'null'],
          properties: {
            limit: { type: 'integer' },
            note: { type: 'string' },
          },
        },
        arrOrNull: {
          type: ['array', 'null'],
          items: { type: 'integer' },
        },
        multiType: { type: ['string', 'integer'] },
        multiTypeNullable: { type: ['string', 'integer', 'null'] },
      },
    }

    const nullInput = {
      intOrNull: null,
      numOrNull: null,
      boolOrNull: null,
      strOrNull: null,
      objOrNull: null,
      arrOrNull: null,
    }
    expect(normalizeToolArgs(nullInput, schema)).toBe(nullInput)

    const coercibleInput = {
      intOrNull: '42',
      numOrNull: '3.5',
      boolOrNull: 'true',
      strOrNull: 'hello',
      objOrNull: { limit: '10', note: null },
      arrOrNull: ['1', '2'],
      multiType: '99',
      multiTypeNullable: '88',
    }
    const snapshot = structuredClone(coercibleInput)
    expect(normalizeToolArgs(coercibleInput, schema)).toEqual({
      intOrNull: 42,
      numOrNull: 3.5,
      boolOrNull: true,
      strOrNull: 'hello',
      objOrNull: { limit: 10 },
      arrOrNull: [1, 2],
      multiType: '99',
      multiTypeNullable: '88',
    })
    expect(coercibleInput).toEqual(snapshot)

    const multiOnly = { multiType: '99', multiTypeNullable: '88' }
    expect(normalizeToolArgs(multiOnly, schema)).toBe(multiOnly)
  })

  it('normalizes nullable anyOf/oneOf wrappers while preserving null and skipping ambiguous unions', () => {
    const schema = {
      type: 'object',
      properties: {
        anyOfInt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        anyOfBool: { anyOf: [{ type: 'null' }, { type: 'boolean' }] },
        oneOfObj: {
          oneOf: [
            {
              type: 'object',
              properties: {
                retries: { type: 'integer' },
                label: { type: 'string' },
              },
            },
            { type: 'null' },
          ],
        },
        ambiguousAnyOf: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        ambiguousNullableOneOf: { oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
      },
    }

    const nullInput = { anyOfInt: null, anyOfBool: null, oneOfObj: null }
    expect(normalizeToolArgs(nullInput, schema)).toBe(nullInput)

    const input = {
      anyOfInt: '15',
      anyOfBool: 'false',
      oneOfObj: { retries: '3', label: null },
      ambiguousAnyOf: '42',
      ambiguousNullableOneOf: '7',
    }
    const snapshot = structuredClone(input)
    expect(normalizeToolArgs(input, schema)).toEqual({
      anyOfInt: 15,
      anyOfBool: false,
      oneOfObj: { retries: 3 },
      ambiguousAnyOf: '42',
      ambiguousNullableOneOf: '7',
    })
    expect(input).toEqual(snapshot)

    const circularUnion: Record<string, unknown> = {}
    circularUnion['anyOf'] = [circularUnion, { type: 'null' }]
    const circularWrap = { type: 'object', properties: { loop: circularUnion } }
    const loopInput = { loop: '42' }
    expect(normalizeToolArgs(loopInput, circularWrap)).toBe(loopInput)
  })

  it('normalizes uniquely discriminated object anyOf/oneOf unions and leaves 0-match or ambiguous branches untouched', () => {
    const commandSchema = {
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { const: 'read' },
            limit: { type: 'integer' },
            encoding: { type: 'string' },
            cursor: { type: ['string', 'null'] },
          },
          required: ['action'],
        },
        {
          type: 'object',
          properties: {
            action: { enum: ['write', 'append'] },
            createDirs: { type: 'boolean' },
            note: { type: 'string' },
          },
          required: ['action'],
        },
      ],
    }

    const writeInput = { action: 'write', createDirs: 'true', note: null }
    const writeSnapshot = structuredClone(writeInput)
    expect(normalizeToolArgs(writeInput, commandSchema)).toEqual({ action: 'write', createDirs: true })
    expect(writeInput).toEqual(writeSnapshot)

    expect(normalizeToolArgs({ action: 'read', limit: '25', encoding: null, cursor: null }, commandSchema))
      .toEqual({ action: 'read', limit: 25, cursor: null })

    // 0 matching branches: unknown discriminant or missing discriminant stays untouched.
    const unknownAction = { action: 'delete', limit: '10' }
    expect(normalizeToolArgs(unknownAction, commandSchema)).toBe(unknownAction)
    const missingAction = { limit: '10' }
    expect(normalizeToolArgs(missingAction, commandSchema)).toBe(missingAction)

    // Nullable discriminated object union inside a nested property.
    const nestedSchema = {
      type: 'object',
      properties: {
        op: {
          anyOf: [
            {
              type: 'object',
              properties: { kind: { enum: ['fast', 'turbo'] }, workers: { type: 'integer' } },
              required: ['kind'],
            },
            {
              type: 'object',
              properties: { kind: { enum: ['safe'] }, strict: { type: 'boolean' } },
              required: ['kind'],
            },
            { type: 'null' },
          ],
        },
      },
    }
    const nullOp = { op: null }
    expect(normalizeToolArgs(nullOp, nestedSchema)).toBe(nullOp)
    expect(normalizeToolArgs({ op: { kind: 'turbo', workers: '4' } }, nestedSchema))
      .toEqual({ op: { kind: 'turbo', workers: 4 } })

    // Overlapping enum branches: shared value stays untouched.
    const overlappingSchema = {
      anyOf: [
        {
          type: 'object',
          properties: { kind: { enum: ['a', 'b'] }, count: { type: 'integer' } },
          required: ['kind'],
        },
        {
          type: 'object',
          properties: { kind: { enum: ['b', 'c'] }, count: { type: 'string' } },
          required: ['kind'],
        },
      ],
    }
    const overlappingInput = { kind: 'b', count: '12' }
    expect(normalizeToolArgs(overlappingInput, overlappingSchema)).toBe(overlappingInput)

    // Unconstrained sibling object branch can also accept the same value: stays untouched.
    const openSiblingSchema = {
      anyOf: [
        {
          type: 'object',
          properties: { action: { const: 'write' }, count: { type: 'integer' } },
          required: ['action'],
        },
        {
          type: 'object',
          properties: { path: { type: 'string' }, count: { type: 'string' } },
          required: ['path'],
        },
      ],
    }
    const openSiblingInput = { action: 'write', path: 'a.txt', count: '12' }
    expect(normalizeToolArgs(openSiblingInput, openSiblingSchema)).toBe(openSiblingInput)

    // Mixed non-object branch alongside object branch: stays untouched.
    const mixedBranchSchema = {
      type: 'object',
      properties: {
        target: {
          anyOf: [
            {
              type: 'object',
              properties: { kind: { const: 'id' }, value: { type: 'integer' } },
              required: ['kind'],
            },
            { type: 'string' },
          ],
        },
      },
    }
    const mixedInput = { target: { kind: 'id', value: '12' } }
    expect(normalizeToolArgs(mixedInput, mixedBranchSchema)).toBe(mixedInput)
  })

  it('passes through unchanged when schema or input is invalid or circular', () => {
    const input = { count: '42' }
    expect(normalizeToolArgs(input, null)).toBe(input)
    expect(normalizeToolArgs(input, { type: 'string' })).toBe(input)
    expect(normalizeToolArgs('raw-string', baseSchema)).toBe('raw-string')

    const circularSchema: Record<string, unknown> = { type: 'object' }
    circularSchema['properties'] = { self: circularSchema }
    const circularArg: Record<string, unknown> = {}
    circularArg['self'] = circularArg
    expect(normalizeToolArgs(circularArg, circularSchema)).toBe(circularArg)
  })
})

describe('pipeline entry normalization and pre-approval validation', () => {
  const strictTool = defineTool({
    name: 'strict_tool',
    description: 'tool with typed required and optional parameters',
    parameters: {
      count: { type: 'integer', required: true },
      ratio: { type: 'number' },
      flag: { type: 'boolean' },
      note: { type: 'string' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return JSON.stringify(args)
    },
  })

  it('normalizes lossless LLM argument coercions before validation and execution', async () => {
    const ctx = await createPipelineContext()
    ctx.tools.register(strictTool)

    const result = await executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('norm-1'),
      name: 'strict_tool',
      arguments: { count: '7', ratio: '2.5', flag: 'true', note: null },
      signal: testSignal,
    })

    expect(result.isError).toBe(false)
    expect(result.value).toBe(JSON.stringify({ count: 7, ratio: 2.5, flag: true }))
  })

  it('rejects invalid defineTool arguments before prompting approval while preserving post-execute and result hooks', async () => {
    const ctx = await createPipelineContext()
    ctx.tools.register(strictTool)
    const agent = await createFakeAgent('pre-approval-invalid')

    let approvalCalls = 0
    const postExecuteResults: Array<ToolExecutionResult> = []
    let resultObserverCalls = 0
    ctx.on('approval/request', () => {
      approvalCalls += 1
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })
    ctx.on('tools/pre-execute', async (): Promise<PreToolDecision> => ({ kind: 'ask', reason: 'confirm' }))
    ctx.on('tools/post-execute', async (_exec, result, next) => {
      postExecuteResults.push(result)
      return next()
    })
    ctx.on('tools/result', () => {
      resultObserverCalls += 1
    })

    const invalid = await executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('invalid-before-ask'),
      name: 'strict_tool',
      arguments: { count: 'not-a-number' },
      agent,
      signal: testSignal,
    })

    expect(invalid.isError).toBe(true)
    expect(invalid.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(approvalCalls).toBe(0)
    expect(postExecuteResults).toHaveLength(1)
    expect(postExecuteResults[0]?.isError).toBe(true)
    expect(postExecuteResults[0]?.isError && postExecuteResults[0].error.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(resultObserverCalls).toBe(1)

    // Arguments that become valid after lossless normalization proceed to approval normally.
    const validAfterNorm = await executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('valid-after-norm'),
      name: 'strict_tool',
      arguments: { count: '12', note: null },
      agent,
      signal: testSignal,
    })
    expect(validAfterNorm.isError).toBe(false)
    expect(approvalCalls).toBe(1)
    expect(postExecuteResults).toHaveLength(2)
    expect(postExecuteResults[1]?.isError).toBe(false)
  })

  it('skips pre-approval validation for non-subset external/MCP schemas', async () => {
    const ctx = await createPipelineContext()
    const agent = await createFakeAgent('pre-approval-mcp')
    const mcpLikeTool: ToolDefinition = {
      name: 'external_tool',
      description: 'external tool with non-subset schema',
      parameters: Object.freeze({
        type: 'object',
        properties: {
          query: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        },
        required: ['query'],
      }),
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      async execute() {
        return 'ok'
      },
    }
    ctx.tools.register(mcpLikeTool)

    let approvalCalls = 0
    ctx.on('approval/request', () => {
      approvalCalls += 1
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })
    ctx.on('tools/pre-execute', async (): Promise<PreToolDecision> => ({ kind: 'ask' }))

    const result = await executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('mcp-ask'),
      name: 'external_tool',
      arguments: {},
      agent,
      signal: testSignal,
    })
    expect(approvalCalls).toBe(1)
    expect(result.isError).toBe(false)
  })
})

describe('ToolNotFoundError scoped fuzzy spelling suggestions', () => {
  const simpleTool = (name: string) => defineTool({
    name,
    description: name,
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      return name
    },
  })

  it('appends up to 3 closest matches and keeps unrelated errors byte-identical', () => {
    expect(new ToolNotFoundError('ghost').message).toBe('unknown tool "ghost"')
    expect(new ToolNotFoundError('ghost', [], ['read_file', 'write_file']).message).toBe('unknown tool "ghost"')
    expect(new ToolNotFoundError('read_fle', [], ['write_file', 'read_file']).message)
      .toBe('unknown tool "read_fle". Did you mean: read_file?')
    expect(new ToolNotFoundError('READ_FILE', [], ['read_file']).message)
      .toBe('unknown tool "READ_FILE". Did you mean: read_file?')
    expect(new ToolNotFoundError('tool_a', [], ['tool_b', 'tool_c', 'tool_d', 'tool_e']).message)
      .toBe('unknown tool "tool_a". Did you mean: tool_b, tool_c, tool_d?')
  })

  it('suggests only caller-visible in-step tools and never leaks restricted or post-step tools', async () => {
    const ctx = await createPipelineContext()
    ctx.tools.register(simpleTool('read_file'))
    ctx.tools.register(simpleTool('secret_tool'))

    const subagent = await createFakeAgent('scoped-subagent')
    let scopedCtx!: Context
    await ctx.plugin(Object.assign((inner: Context) => {
      scopedCtx = createScope(inner, subagent).ctx
    }, { inject: ['tools'] }))
    scopedCtx.tools.restrict({ allow: ['read_file'] })

    const typoAllowed = await executeModelToolFixture(ctx, {
      callId: brandString<ToolCallId>('typo-allowed'),
      name: 'read_fle',
      arguments: {},
      agent: subagent,
      signal: testSignal,
    })
    expect(typoAllowed.isError).toBe(true)
    expect(typoAllowed.error?.message).toBe('unknown tool "read_fle". Did you mean: read_file?')

    // Restricted tool must never appear in suggestions.
    const typoRestricted = await executeModelToolFixture(ctx, {
      callId: brandString<ToolCallId>('typo-restricted'),
      name: 'secret_too',
      arguments: {},
      agent: subagent,
      signal: testSignal,
    })
    expect(typoRestricted.isError).toBe(true)
    expect(typoRestricted.error?.message).toBe('unknown tool "secret_too"')

    // Tools registered after ToolStep.capture must never leak into suggestions for that step.
    const step = ToolStep.capture(ctx.tools, subagent)
    scopedCtx.tools.register(simpleTool('later_tool'))
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: brandString<ToolCallId>('typo-step'), name: 'later_too', arguments: '{}' }],
      agent: subagent,
      toolStep: step,
      signal: testSignal,
    })
    expect(batch.results[0]?.result.error?.message).toBe('unknown tool "later_too"')
  })
})
