import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { DomainHandle, DomainOptions, PluginStateApi } from '@deepseek-ai/dsh-plugin-state'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as avenloGraph from '../src/index.ts'

interface RegisteredTool {
  readonly name: string
  readonly description: string
  execute(args: Record<string, unknown>): Promise<unknown>
}

class FakePluginState implements PluginStateApi {
  readonly values = new Map<string, JsonValue>()

  register(domain: string, options: DomainOptions = {}): DomainHandle {
    const scope = options.scope ?? { kind: 'global' }
    const key = scope.kind === 'session' ? `${domain}:${scope.id}` : `${domain}:*`
    return {
      write: (value) => { this.values.set(key, value) },
      read: () => this.values.get(key),
      clear: () => { this.values.delete(key) },
    }
  }
}

function createFakeAgent(
  id: SessionId,
  cwd: string,
  agentPreset: string | undefined,
  parentSession?: SessionId,
): { agent: Agent; tools: RegisteredTool[] } {
  const tools: RegisteredTool[] = []
  const agent = {
    id,
    session: {
      id,
      header: {
        cwd,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        ...(parentSession === undefined ? {} : { origin: 'subagent', parentSession }),
      },
    },
    ctx: {
      get: () => undefined,
      tools: {
        register: (def: RegisteredTool) => {
          tools.push(def)
          return () => {}
        },
      },
    },
  } as never
  return { agent, tools }
}

describe('avenlo-graph static creation-time agentPreset freeze', () => {
  let cwd: string

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'avenlo-graph-preset-'))
  })

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('registers graph tools synchronously ONLY for chat and super-agent preset agents (0 tools for standard, minimal, or undefined preset)', async () => {
    const ctx = new Context()
    const chatRootId = 'preset-chat-root' as SessionId
    const superRootId = 'preset-super-root' as SessionId
    const stdRootId = 'preset-standard-root' as SessionId
    const minRootId = 'preset-minimal-root' as SessionId
    const undefRootId = 'preset-undefined-root' as SessionId
    const stdSubId = 'preset-standard-sub' as SessionId
    const lateChatId = 'preset-late-chat' as SessionId
    const lateSuperId = 'preset-late-super' as SessionId
    const lateStdId = 'preset-late-standard' as SessionId
    const lateMinId = 'preset-late-minimal' as SessionId

    const chatEntry = createFakeAgent(chatRootId, cwd, 'chat')
    const superEntry = createFakeAgent(superRootId, cwd, 'super-agent')
    const stdEntry = createFakeAgent(stdRootId, cwd, 'standard')
    const minEntry = createFakeAgent(minRootId, cwd, 'minimal')
    const undefEntry = createFakeAgent(undefRootId, cwd, undefined)
    const stdSubEntry = createFakeAgent(stdSubId, cwd, 'standard', stdRootId)
    const lateChatEntry = createFakeAgent(lateChatId, cwd, 'chat')
    const lateSuperEntry = createFakeAgent(lateSuperId, cwd, 'super-agent')
    const lateStdEntry = createFakeAgent(lateStdId, cwd, 'standard')
    const lateMinEntry = createFakeAgent(lateMinId, cwd, 'minimal')

    const map = new Map<SessionId, Agent>([
      [chatRootId, chatEntry.agent],
      [superRootId, superEntry.agent],
      [stdRootId, stdEntry.agent],
      [minRootId, minEntry.agent],
      [undefRootId, undefEntry.agent],
      [stdSubId, stdSubEntry.agent],
    ])
    const agents: Partial<AgentRegistry> = {
      list: () => [...map.values()],
      get: id => map.get(id),
    }

    ctx.provide('agents', agents as AgentRegistry)
    ctx.provide('tools', {} as never)
    ctx.provide('pluginState', new FakePluginState())
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) } as never)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(avenloGraph)

    expect(chatEntry.tools.length).toBeGreaterThan(0)
    expect(superEntry.tools.length).toBeGreaterThan(0)
    expect(stdEntry.tools).toEqual([])
    expect(minEntry.tools).toEqual([])
    expect(undefEntry.tools).toEqual([])
    expect(stdSubEntry.tools).toEqual([])

    // Dynamically created agents at agent/created must synchronously receive tools iff preset is chat or super-agent.
    map.set(lateChatId, lateChatEntry.agent)
    map.set(lateSuperId, lateSuperEntry.agent)
    map.set(lateStdId, lateStdEntry.agent)
    map.set(lateMinId, lateMinEntry.agent)
    ctx.emit('agent/created', { agent: lateChatEntry.agent, source: 'startup' })
    ctx.emit('agent/created', { agent: lateSuperEntry.agent, source: 'startup' })
    ctx.emit('agent/created', { agent: lateStdEntry.agent, source: 'startup' })
    ctx.emit('agent/created', { agent: lateMinEntry.agent, source: 'startup' })

    expect(lateChatEntry.tools.length).toBeGreaterThan(0)
    expect(lateSuperEntry.tools.length).toBeGreaterThan(0)
    expect(lateStdEntry.tools).toEqual([])
    expect(lateMinEntry.tools).toEqual([])

    await ctx.fiber.dispose()
  })
})
