import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type Inbox } from '@deepseek-ai/dsh-agent'
import { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { CordisInspectRegistryService } from '@deepseek-ai/dsh-cordis-host-runner'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as CordisInspectProviders from '../src/host.ts'
import * as ToolCordis from '../src/index.ts'

/**
 * The Host inspect providers are one process-global set: the host entry
 * registers them beside the registry, and the per-session tool rows only read
 * them. Mounting several presets that carry `tool-cordis` over the shared
 * registry is covered by `apps/cli/tests/web-agent-presets.e2e.ts`.
 */

async function host(): Promise<Context> {
  const ctx = new Context()
  // The tool registry injects `systemPrompt`; nothing under test registers a prompt section.
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRegistry)
  await ctx.plugin(CordisInspectRegistryService, 10_000)
  return ctx
}

describe('the cordis-inspect-providers host entry', () => {
  it('registers the first-party Host providers and withdraws them on disposal', async () => {
    const ctx = await host()
    const fiber = ctx.plugin(CordisInspectProviders)
    await fiber

    expect(ctx.cordisInspect.list().map(provider => provider.id)).toEqual(['Service', 'Event', 'Config', 'Tool'])

    await fiber.dispose()
    expect(ctx.cordisInspect.list()).toEqual([])
  })

  it('allows cordis_inspect_list and cordis_inspect_query in plan mode', async () => {
    const ctx = await host()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
    await ctx.plugin(PlanModeController, { section: 'Plan carefully.' })
    await ctx.plugin(CordisInspectProviders)
    await ctx.plugin(ToolCordis)

    const session = ctx.sessions.create(SessionId('plan-cordis-agent'))
    const inbox: Inbox = {
      nextTurn: [],
      nextStep: [],
      clear() {},
      append() {},
      prepend() {},
      replace: () => false,
      remove: () => false,
      splice: () => [],
    }
    const agent: Agent = {
      id: session.id,
      ctx,
      session,
      options: {},
      status: 'idle',
      inbox,
      send() {},
      followup() {},
      steer() {},
      inject() {},
      cancel() {},
      whenIdle: () => Promise.resolve(),
      runMaintenance: task => task(new AbortController().signal),
      tryGenerateEphemeral: async () => ({ kind: 'unavailable' as const }),
    }
    await ctx.agents.register(agent)

    try {
      ctx.planMode.set(agent, true)

      const listed = await ctx.tools.execute({
        name: 'cordis_inspect_list',
        callId: ToolCallId('plan-cordis-list'),
        arguments: {},
        agent,
        signal: new AbortController().signal,
      })
      expect(listed.isError).toBe(false)
      const listValue = listed.value as { providers: Array<{ id: string }> }
      expect(listValue.providers.some(provider => provider.id === 'Tool')).toBe(true)

      const queried = await ctx.tools.execute({
        name: 'cordis_inspect_query',
        callId: ToolCallId('plan-cordis-query'),
        arguments: { platform: 'host', provider: 'Tool', method: 'listTools', input: {} },
        agent,
        signal: new AbortController().signal,
      })
      expect(queried.isError).toBe(false)
      const queryValue = queried.value as {
        platform: string
        provider: string
        method: string
        data: { tools: Array<{ name: string }> }
      }
      expect(queryValue).toMatchObject({ platform: 'host', provider: 'Tool', method: 'listTools' })
      expect(queryValue.data.tools.map(tool => tool.name)).toEqual(
        expect.arrayContaining(['cordis_inspect_list', 'cordis_inspect_query']),
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
