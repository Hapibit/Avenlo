/**
 * Regression tests for live visible-tool schema injection on repeated `INVALID_ARGS`
 * streaks (`invalid × 2` and `invalid × 4`) and strict non-leakage on restricted tools.
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError, type PostToolDecision, type ToolExecution, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import { describe, expect, it } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const d = ctx.on('agent/status', ({ agent: s, status }) => {
      if (s === agent && status === 'idle') {
        d()
        resolve()
      }
    })
  })
}

function reminders(agent: Agent): { text: string; source: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind !== 'user')
    .map(e => ({
      text: e.data.content.map(block => (block.type === 'text' ? block.text : '')).join('|'),
      source: e.data.source,
    }))
}

describe('invalid-call streak live schema recovery', () => {
  it('injects live visible tool schema at invalid × 2 and escalates again at invalid × 4', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(RepeatToolGuard)

    ctx.tools.register(defineTool({
      name: 'strict_graph_patch',
      description: 'Patch a graph file.',
      parameters: {
        path: { type: 'string', required: true },
        mode: { type: 'string', required: true, enum: ['merge', 'replace'] },
        dry_run: { type: 'boolean' },
      },
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'strict_note_write',
      description: 'Write a structured note.',
      parameters: {
        title: { type: 'string', required: true },
        priority: { type: 'integer' },
      },
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    // Alternate two tools with distinct bad args so exact-repeat (Priority 1) & same-tool error (Priority 3)
    // do not preempt the invalid-call streak reminders at count 2 and count 4.
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'strict_graph_patch', { path: 'a.json', mode: 'BAD_1' }),
      toolCallResponse('c2', 'strict_graph_patch', { path: 'a.json', mode: 'BAD_2' }),
      toolCallResponse('c3', 'strict_note_write', { title: 123 }),
      toolCallResponse('c4', 'strict_note_write', { title: 456 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('invalid-streak-1'), { provider: 'mock', model: 'mock' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await waitForIdle(ctx, agent)

      const found = reminders(agent)
      expect(found).toHaveLength(2)
      expect(found[0]?.source).toEqual({
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'strict_graph_patch invalid × 2',
      })
      expect(found[0]?.text).toContain('Live schema for "strict_graph_patch"')
      expect(found[0]?.text).toContain('path:string')
      expect(found[0]?.text).toContain('"merge"|"replace"')

      expect(found[1]?.source).toEqual({
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'strict_note_write invalid × 4',
      })
      expect(found[1]?.text).toContain('Live schema for "strict_note_write"')
      expect(found[1]?.text).toContain('title:string')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never leaks schemas for tools hidden via agent.ctx.tools.restrict', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(RepeatToolGuard)

    ctx.tools.register(defineTool({
      name: 'secret_admin_tool',
      description: 'Hidden tool.',
      parameters: {
        secret_key: { type: 'string', required: true },
      },
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    const adapter = new MockAdapter([
      toolCallResponse('u1', 'secret_admin_tool', { a: 1 }),
      toolCallResponse('u2', 'secret_admin_tool', { a: 2 }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('invalid-streak-hidden'), { provider: 'mock', model: 'mock' })
      agent.ctx.tools.restrict({ deny: ['secret_admin_tool'] })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await waitForIdle(ctx, agent)

      const found = reminders(agent)
      expect(found).toHaveLength(1)
      expect(found[0]?.text).not.toContain('secret_key')
      expect(found[0]?.text).not.toContain('Live schema')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('injects zero-parameter live schema hint when a no-arg tool throws ToolArgsError twice', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(RepeatToolGuard)

    ctx.tools.register(defineTool({
      name: 'strict_status_probe',
      description: 'Read status with no parameters.',
      parameters: {},
      output: okOutput,
      execute: (rawArgs) => {
        const keys = Object.keys(rawArgs)
        if (keys.length > 0) throw new ToolArgsError([`unexpected keys: ${keys.join(', ')}`])
        return Promise.resolve({ ok: true })
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('z1', 'strict_status_probe', { scope: 'global' }),
      toolCallResponse('z2', 'strict_status_probe', { filter: 'all' }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('invalid-streak-zero-arg'), { provider: 'mock', model: 'mock' })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await waitForIdle(ctx, agent)

      const found = reminders(agent)
      expect(found).toHaveLength(1)
      expect(found[0]?.text).toContain('Live schema for "strict_status_probe": (no parameters; pass {})')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resets invalid-call streak synchronously on a concurrent success and summarizes >8 required params and anyOf unions', async () => {
    const ctx = new Context()
    const manyProps: Record<string, unknown> = {}
    const manyReq: string[] = []
    for (let i = 1; i <= 10; i += 1) {
      const key = `req_${String(i)}`
      manyProps[key] = { type: 'string' }
      manyReq.push(key)
    }
    manyProps['nullable_opt'] = { anyOf: [{ type: 'string' }, { type: 'null' }] }

    const toolDef = {
      name: 'big_schema_tool',
      parameters: { type: 'object', properties: manyProps, required: manyReq },
    }
    ctx.provide('tools', { get: (name: string) => (name === 'big_schema_tool' ? toolDef : undefined) } as never)
    RepeatToolGuard.apply(ctx, { thresholds: [3, 5, 8], include: [], exclude: [], restartCountAfter: [], argumentsPreviewChars: 500 })

    const agent = { id: 'guard-race-agent', ctx, session: { id: brandString<SessionId>('guard-race-session') } } as Agent
    const makeExec = (args: Record<string, unknown>): ToolExecution => ({
      agent,
      name: 'big_schema_tool',
      arguments: args,
    } as ToolExecution)
    const invalidResult: ToolExecutionResult = {
      isError: true,
      content: [],
      error: { message: 'invalid', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
    }
    const okResult: ToolExecutionResult = { isError: false, value: { ok: true }, content: [] }

    try {
      await ctx.waterfall(
        'tools/post-execute',
        makeExec({ x: 1 }),
        invalidResult,
        (): Promise<PostToolDecision> => Promise.resolve({ kind: 'accept' }),
      )
      let releaseOk!: () => void
      const okCall: Promise<PostToolDecision> = ctx.waterfall(
        'tools/post-execute',
        makeExec({ ok: true }),
        okResult,
        (): Promise<PostToolDecision> => new Promise((resolve) => {
          releaseOk = () => { resolve({ kind: 'accept' }) }
        }),
      )
      const afterConcurrentOk: PostToolDecision = await ctx.waterfall(
        'tools/post-execute',
        makeExec({ x: 2 }),
        invalidResult,
        (): Promise<PostToolDecision> => Promise.resolve({ kind: 'accept' }),
      )
      expect(afterConcurrentOk.additionalContexts ?? []).toHaveLength(0)

      releaseOk()
      await okCall
      const secondConsecutiveFail: PostToolDecision = await ctx.waterfall(
        'tools/post-execute',
        makeExec({ x: 3 }),
        invalidResult,
        (): Promise<PostToolDecision> => Promise.resolve({ kind: 'accept' }),
      )
      const text = secondConsecutiveFail.additionalContexts?.[0]?.content
        .map(block => (block.type === 'text' ? block.text : ''))
        .join('') ?? ''
      expect(text).toContain('req_8:string, ...]')
      expect(text).not.toContain('req_9')
      expect(text).toContain('nullable_opt:string|null')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
