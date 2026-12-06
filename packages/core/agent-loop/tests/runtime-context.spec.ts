import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { RuntimeContextProjection } from '../src/runtime-context.ts'
import { MockAdapter, textResponse } from './mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test-compaction': { kind: 'test-compaction' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'

function contextMessage(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE },
  })
}

function runtimeMessages(request: GenerateOptions): readonly RequestMessage[] {
  return request.messages.filter(message => message.source?.kind === SOURCE)
}

function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    .join('\n')
}

describe('RuntimeContextProjection', () => {
  it('restores the latest visible owned snapshot and ignores other sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('runtime-context-replay'))
    const retained = session.append('user/message', contextMessage('retained'), { surfaceOp: 'append' })
    const shadowed = session.append('user/message', contextMessage('shadowed'), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', startSeq: shadowed.seq, endSeq: shadowed.seq },
      sourceEventSeqs: [shadowed.seq],
    })

    const projection = new RuntimeContextProjection(ctx, session)
    expect(session.surface.nodes).toContain(retained.seq)
    expect(projection.project('retained', [])).toBeUndefined()
    expect(projection.project('next', [{ name: 'sandbox:policy', text: 'policy' }])?.source).toEqual({
      kind: SOURCE,
      form: 'snapshot',
      sections: [{ name: 'sandbox:policy', text: 'policy' }],
    })

    const other = ctx.sessions.create(SessionId('runtime-context-other'))
    other.append('user/message', contextMessage('other'), { surfaceOp: 'append' })
    expect(projection.project('retained', [])).toBeUndefined()
  })

  it('ignores inherited runtime-context events on delegated subagent forks while preserving user-fork restore', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      const parent = ctx.sessions.create(SessionId('rc-parent'))
      parent.append('user/message', contextMessage('shared-context-text'), { surfaceOp: 'append' })
      const events = parent.snapshotEvents()
      const boundary = events.at(-1)!.seq

      const subagentFork = ctx.sessions.create(SessionId('rc-subagent-fork'), {
        seed: buildForkSeed(events, boundary),
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: { parentSession: parent.id, isSeeded: true, origin: 'subagent' },
      })
      const subagentProjection = new RuntimeContextProjection(ctx, subagentFork)
      // Same text as parent's inherited snapshot still produces an own snapshot; empty does not emit CLEARED.
      expect(subagentProjection.project('', [])).toBeUndefined()
      const own = subagentProjection.project('shared-context-text', [{ name: 'shared', text: 'shared-context-text' }])
      expect(own).toBeDefined()
      subagentFork.append('user/message', own!, { surfaceOp: 'append' })
      // A resumed delegated subagent restores from its own committed snapshot and deduplicates against it.
      const resumed = new RuntimeContextProjection(ctx, subagentFork)
      expect(resumed.project('shared-context-text', [{ name: 'shared', text: 'shared-context-text' }])).toBeUndefined()

      const userFork = ctx.sessions.create(SessionId('rc-user-fork'), {
        seed: buildForkSeed(events, boundary),
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: { parentSession: parent.id, isSeeded: true },
      })
      const userProjection = new RuntimeContextProjection(ctx, userFork)
      expect(userProjection.project('shared-context-text', [])).toBeUndefined()
      expect(userProjection.project('', [])?.content[0]).toEqual({
        type: 'text',
        text: 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('filters inherited runtime-context from delegated subagent fork requests while preserving user forks and session log', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })

      const parentId = SessionId('fork-req-parent')
      const subagentSameId = SessionId('fork-req-subagent-same')
      const subagentEmptyId = SessionId('fork-req-subagent-empty')
      const userForkId = SessionId('fork-req-user')
      ctx.systemPrompt.context({
        name: 'scope:fact',
        order: 100,
        required: true,
        interpolate: false,
        text: (context) => {
          const id = context.agent?.id
          if (id === parentId) return 'shared-fact'
          if (id === subagentSameId) return 'shared-fact'
          if (id === userForkId) return 'user-fork-fact'
          return ''
        },
      })

      const adapter = new MockAdapter([
        textResponse('parent reply'),
        textResponse('subagent same reply'),
        textResponse('subagent empty reply'),
        textResponse('user fork reply'),
      ])
      ctx.llm.registerAdapter(['mock'], adapter)

      const parent = await ctx.agentLoop.create(parentId, { provider: 'mock', model: 'mock' })
      parent.followup(createUserMessage({ content: [{ type: 'text', text: 'parent question' }], source: { kind: 'user' } }))
      await parent.whenIdle()
      const events = parent.session.snapshotEvents()
      const boundary = events.at(-1)!.seq

      // Delegated fork whose current context text happens to match the parent's inherited snapshot:
      // must drop the inherited snapshot and emit its own snapshot so the request still carries exactly 1.
      const subagentSame = (await ctx.agents.create({
        sessionId: subagentSameId,
        parentAgent: parent,
        seed: buildForkSeed(events, boundary),
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: { parentSession: parentId, isSeeded: true, origin: 'subagent' },
        agentOptions: { provider: 'mock', model: 'mock' },
      })).agent
      subagentSame.followup(createUserMessage({ content: [{ type: 'text', text: 'subagent same task' }], source: { kind: 'user' } }))
      await subagentSame.whenIdle()
      const sameRequest = adapter.requests[1]!
      expect(runtimeMessages(sameRequest)).toHaveLength(1)
      expect(requestText(sameRequest)).toContain('parent question')
      expect(requestText(sameRequest)).toContain('shared-fact')
      // Original Session log and deriveSurfaceMessages() keep the inherited snapshot untouched.
      expect(subagentSame.session.deriveSurfaceMessages().filter(
        entry => entry.message.source.kind === SOURCE,
      )).toHaveLength(2)

      // Delegated fork with no active runtime context: must omit the inherited snapshot and not write CLEARED.
      const subagentEmpty = (await ctx.agents.create({
        sessionId: subagentEmptyId,
        parentAgent: parent,
        seed: buildForkSeed(events, boundary),
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: { parentSession: parentId, isSeeded: true, origin: 'subagent' },
        agentOptions: { provider: 'mock', model: 'mock' },
      })).agent
      subagentEmpty.followup(createUserMessage({ content: [{ type: 'text', text: 'subagent empty task' }], source: { kind: 'user' } }))
      await subagentEmpty.whenIdle()
      const emptyRequest = adapter.requests[2]!
      expect(runtimeMessages(emptyRequest)).toHaveLength(0)
      expect(requestText(emptyRequest)).toContain('parent question')
      expect(requestText(emptyRequest)).not.toContain('shared-fact')
      expect(requestText(emptyRequest)).not.toContain('Current runtime context: none')
      expect(subagentEmpty.session.snapshotEvents().filter(
        event => event.seq >= subagentEmpty.session.inheritedEventCount
          && event.type === 'user/message' && event.data.source.kind === SOURCE,
      )).toHaveLength(0)
      expect(subagentEmpty.session.deriveSurfaceMessages().filter(
        entry => entry.message.source.kind === SOURCE,
      )).toHaveLength(1)

      // User-initiated fork retains its inherited runtime-context prefix plus its own snapshot.
      const userFork = (await ctx.agents.create({
        sessionId: userForkId,
        seed: buildForkSeed(events, boundary),
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: { parentSession: parentId, isSeeded: true },
        agentOptions: { provider: 'mock', model: 'mock' },
      })).agent
      userFork.followup(createUserMessage({ content: [{ type: 'text', text: 'user fork question' }], source: { kind: 'user' } }))
      await userFork.whenIdle()
      const userForkRequest = adapter.requests[3]!
      expect(runtimeMessages(userForkRequest)).toHaveLength(2)
      expect(requestText(userForkRequest)).toContain('shared-fact')
      expect(requestText(userForkRequest)).toContain('user-fork-fact')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
