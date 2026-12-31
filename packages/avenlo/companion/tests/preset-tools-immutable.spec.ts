import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { CompanionStore } from '../src/store.ts'

const COMPANION_TOOL_NAMES = [
  'avenlo_companion_get',
  'avenlo_companion_profile_set',
  'avenlo_companion_growth',
  'avenlo_companion_mood',
  'avenlo_companion_vitals',
  'avenlo_companion_posture',
  'avenlo_companion_life',
  'avenlo_companion_body',
  'avenlo_companion_todo',
] as const

const SUPER_AGENT_CORE_COMPANION_TOOLS = [
  'avenlo_companion_get',
  'avenlo_companion_profile_set',
  'avenlo_companion_posture',
  'avenlo_companion_todo',
] as const

const SUPER_AGENT_PRUNED_COMPANION_TOOLS = [
  'avenlo_companion_growth',
  'avenlo_companion_mood',
  'avenlo_companion_vitals',
  'avenlo_companion_life',
  'avenlo_companion_body',
] as const

class CapturingEchoAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `ack-${String(this.requests.length)}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: (() => Promise<void>)[] = []
const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  closeAllCompanionCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + 'avenlo-preset-immutable-')) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function setupHarness() {
  const root = await mkdtemp(join(tmpdir(), 'avenlo-preset-immutable-'))
  tempDirs.push(root)
  vi.stubEnv('DSH_HOME', root)

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())

  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false },
  })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(BasicCompactionEngine)
  await ctx.plugin(TokenMeter)

  ctx.tools.register(defineContentToolFixture({
    name: 'read',
    description: 'Read a file.',
    parameters: { path: { type: 'string', required: true } },
    async execute() { return [{ type: 'text', text: 'content' }] },
  }))

  const adapter = new CapturingEchoAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(companion)
  await mountAgentLoopTestHarness(ctx)
  return { ctx, adapter }
}

function serializeToolsBytes(request: GenerateOptions): Buffer {
  return Buffer.from(JSON.stringify(request.tools ?? []), 'utf8')
}

function serializedRuntimeText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

function serializedSystemText(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'system')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

describe('preset static tool & prompt immutability across 5 consecutive turns', () => {
  it('standard preset: 0 tool byte changes, 0 companion sections/contexts, 0 system/message rewrites, 0 companion tools across 5 turns', async () => {
    const { ctx, adapter } = await setupHarness()

    const handle = await ctx.agents.create({
      sessionId: SessionId('standard-5-turn'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'standard' },
    })
    cleanups.push(() => handle.dispose())
    const agent = handle.agent

    // Zero companion tools registered on standard preset.
    for (const toolName of COMPANION_TOOL_NAMES) {
      expect(agent.ctx.tools.get(toolName, agent), `standard must not expose ${toolName}`).toBeUndefined()
    }

    const prompts = [
      'Inspect packages/core/agent/src/index.ts',
      'What does AgentRegistry.list return?',
      'Check the error codes in LlmError',
      'Summarize the module boundary',
      'Confirm invariants hold',
    ]

    for (const text of prompts) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const lastTurnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
      expect(lastTurnEnd?.type === 'turn/end' ? lastTurnEnd.data.reason.kind : undefined).toBe('completed')
    }

    expect(adapter.requests).toHaveLength(5)

    // 0 changes in serialized tool byte sequence across all 5 turns.
    const baselineToolBytes = serializeToolsBytes(adapter.requests[0]!)
    for (let i = 1; i < adapter.requests.length; i += 1) {
      expect(serializeToolsBytes(adapter.requests[i]!).equals(baselineToolBytes)).toBe(true)
    }

    // 0 avenlo-companion tools, 0 companion sections, 0 companion runtime contexts on every turn.
    for (const req of adapter.requests) {
      const toolNames = (req.tools ?? []).map(tool => tool.name)
      expect(toolNames.filter(name => name.startsWith('avenlo_companion_'))).toEqual([])
      expect(toolNames).toContain('read')

      const sysText = serializedSystemText(req)
      const rtText = serializedRuntimeText(req)
      expect(sysText).not.toContain('avenlo-companion')
      expect(sysText).not.toContain('大肥鱼')
      expect(sysText).not.toContain('学习与情绪陪伴')
      expect(rtText).not.toContain('avenlo-companion')
      expect(rtText).not.toContain('companion_expression')
      expect(rtText).not.toContain('tutoring_affect')
      expect(rtText).not.toContain('大肥鱼')
    }

    // 0 system/message rewrites across all 5 turns.
    const systemMessageEvents = agent.session.snapshotEvents().filter(event => event.type === 'system/message')
    expect(systemMessageEvents.length).toBeLessThanOrEqual(1)

    // Also verify undefined preset has zero companion injection.
    const defaultHandle = await ctx.agents.create({
      sessionId: SessionId('undefined-preset-check'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => defaultHandle.dispose())
    for (const toolName of COMPANION_TOOL_NAMES) {
      expect(defaultHandle.agent.ctx.tools.get(toolName, defaultHandle.agent)).toBeUndefined()
    }
  })

  it('chat preset: companion tools registered synchronously before attachSession resolves (before step 1), 0 tool byte changes across 5 turns, and persona/plugin-state works cleanly', async () => {
    const { ctx, adapter } = await setupHarness()

    // Delay attachSession with an explicit gate to prove ALL companion tools and sections
    // are registered SYNCHRONOUSLY inside agent/created BEFORE any post-await code runs.
    const origAttach = Object.getOwnPropertyDescriptor(CompanionStore.prototype, 'attachSession')!.value as (
      this: CompanionStore,
      sessionId: SessionId,
    ) => Promise<void>
    const attachGate = Promise.withResolvers<undefined>()
    let toolsRegisteredWhileAttachPending = false
    let attachCalled = false

    vi.spyOn(CompanionStore.prototype, 'attachSession').mockImplementation(function (this: CompanionStore, sessionId) {
      attachCalled = true
      const createdAgent = ctx.agents.get(sessionId)
      if (createdAgent !== undefined) {
        toolsRegisteredWhileAttachPending = COMPANION_TOOL_NAMES.every(
          toolName => createdAgent.ctx.tools.get(toolName, createdAgent) !== undefined,
        )
      }
      return attachGate.promise.then(() => origAttach.call(this, sessionId))
    })

    const createPromise = ctx.agents.create({
      sessionId: SessionId('chat-5-turn'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'chat' },
    })

    // Wait a microtask so attachSession has been entered while still gated.
    await vi.waitFor(() => { expect(attachCalled).toBe(true) })
    expect(toolsRegisteredWhileAttachPending).toBe(true)

    attachGate.resolve(undefined)
    const handle = await createPromise
    cleanups.push(() => handle.dispose())
    const agent = handle.agent

    const prompts = [
      '早安呀',
      '今天天气真不错',
      '刚才散步看到一只小猫',
      '晚上想喝热奶茶',
      '谢谢你陪我聊天',
    ]

    for (const text of prompts) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const lastTurnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
      expect(lastTurnEnd?.type === 'turn/end' ? lastTurnEnd.data.reason.kind : undefined).toBe('completed')
    }

    expect(adapter.requests).toHaveLength(5)

    // 0 changes in serialized tool byte sequence across all 5 turns.
    const baselineToolBytes = serializeToolsBytes(adapter.requests[0]!)
    const firstTurnToolNames = (adapter.requests[0]?.tools ?? []).map(tool => tool.name)
    for (const toolName of COMPANION_TOOL_NAMES) {
      expect(firstTurnToolNames).toContain(toolName)
    }
    for (let i = 1; i < adapter.requests.length; i += 1) {
      expect(serializeToolsBytes(adapter.requests[i]!).equals(baselineToolBytes)).toBe(true)
    }

    // Companion persona static section and plugin-state projection are active on chat preset.
    const firstSystem = serializedSystemText(adapter.requests[0]!)
    const firstRuntime = serializedRuntimeText(adapter.requests[0]!)
    expect(firstSystem.length).toBeGreaterThan(0)
    expect(firstRuntime).toContain('<current_plugin_state>')
    expect(firstRuntime).toContain('"domain":"avenlo-companion"')
    expect(firstRuntime).toContain('"domain":"avenlo-companion-posture"')
    expect(firstRuntime).toContain('大肥鱼')

    // 0 system/message rewrites across turns 2..5.
    const systemMessageEvents = agent.session.snapshotEvents().filter(event => event.type === 'system/message')
    expect(systemMessageEvents).toHaveLength(1)
  })

  it('[R4 P0-2] super-agent root preset receives core companion tools statically, omits optional lifestyle tools, and blocks minimal/subagent', async () => {
    const { ctx, adapter } = await setupHarness()

    const superHandle = await ctx.agents.create({
      sessionId: SessionId('super-agent-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'super-agent' },
    })
    cleanups.push(() => superHandle.dispose())

    for (const toolName of SUPER_AGENT_CORE_COMPANION_TOOLS) {
      expect(superHandle.agent.ctx.tools.get(toolName, superHandle.agent), `super-agent should expose ${toolName}`).toBeDefined()
    }
    for (const toolName of SUPER_AGENT_PRUNED_COMPANION_TOOLS) {
      expect(superHandle.agent.ctx.tools.get(toolName, superHandle.agent), `super-agent should omit ${toolName}`).toBeUndefined()
    }

    for (const text of ['你好呀', '帮我记一下今天状态']) {
      superHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await superHandle.agent.whenIdle()
    }
    expect(adapter.requests).toHaveLength(2)
    expect(serializeToolsBytes(adapter.requests[1]!).equals(serializeToolsBytes(adapter.requests[0]!))).toBe(true)
    const superToolNames = (adapter.requests[0]?.tools ?? []).map(tool => tool.name)
    for (const toolName of SUPER_AGENT_CORE_COMPANION_TOOLS) {
      expect(superToolNames).toContain(toolName)
    }
    for (const toolName of SUPER_AGENT_PRUNED_COMPANION_TOOLS) {
      expect(superToolNames).not.toContain(toolName)
    }
    expect(serializedRuntimeText(adapter.requests[0]!)).toContain('"domain":"avenlo-companion"')

    // minimal root and super-agent subagent MUST remain blocked
    const minimalHandle = await ctx.agents.create({
      sessionId: SessionId('minimal-root-check'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'minimal' },
    })
    cleanups.push(() => minimalHandle.dispose())
    const subHandle = await ctx.agents.create({
      sessionId: SessionId('super-agent-subagent-check'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: superHandle.agent.session.id, agentPreset: 'super-agent' },
    })
    cleanups.push(() => subHandle.dispose())

    for (const toolName of COMPANION_TOOL_NAMES) {
      expect(minimalHandle.agent.ctx.tools.get(toolName, minimalHandle.agent)).toBeUndefined()
      expect(subHandle.agent.ctx.tools.get(toolName, subHandle.agent)).toBeUndefined()
    }
  })
})
