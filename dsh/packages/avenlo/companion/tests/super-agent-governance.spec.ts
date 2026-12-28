import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import * as companion from '../src/index.ts'
import { KvCacheTelemetry } from '../src/kv-cache-telemetry.ts'
import {
  MAX_OUTPUT_BUDGET_TOKENS,
  MIN_OUTPUT_BUDGET_TOKENS,
  OUTPUT_BUDGET_EXCEEDED_CODE,
  OutputBudgetExceededError,
  OutputBudgetPoolManager,
  parseOutputBudgetDirective,
  type BudgetSessionLike,
  type OutputBudgetChangeEvent,
} from '../src/output-budget-pool.ts'
import {
  SUBAGENT_NON_DELEGATED_TOOLS,
  SubagentToolIsolation,
  installSuperAgentGovernance,
  isForkedSubagent,
} from '../src/super-agent-governance.ts'

type ScriptedResponse =
  | {
    readonly kind: 'text'
    readonly text: string
    readonly usage?: TokenUsage
    readonly onBeforeFinish?: () => void | Promise<void>
  }
  | {
    readonly kind: 'tool-call'
    readonly callId: string
    readonly name: string
    readonly args: Record<string, unknown>
    readonly usage?: TokenUsage
  }

class ScriptedUsageAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly queueBySession = new Map<string, ScriptedResponse[]>()

  enqueue(sessionId: string, ...responses: ScriptedResponse[]): void {
    const list = this.queueBySession.get(sessionId) ?? []
    list.push(...responses)
    this.queueBySession.set(sessionId, list)
  }

  pendingCount(sessionId: string): number {
    return this.queueBySession.get(sessionId)?.length ?? 0
  }

  clear(sessionId: string): void {
    this.queueBySession.delete(sessionId)
  }

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const sessionKey = request.sessionId ?? ''
    const next = this.queueBySession.get(sessionKey)?.shift()
      ?? { kind: 'text' as const, text: 'ok' }

    if (next.kind === 'tool-call') {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(next.callId),
          name: next.name,
          arguments: JSON.stringify(next.args),
        },
      }
      if (next.usage !== undefined) {
        yield { type: 'usage', usage: next.usage }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: next.text } }
    if (next.onBeforeFinish !== undefined) {
      await next.onBeforeFinish()
    }
    if (next.usage !== undefined) {
      yield { type: 'usage', usage: next.usage }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllCompanionCoreDbs()
  for (const dispose of cleanup.splice(0).reverse()) {
    await dispose()
  }
  closeAllCompanionCoreDbs()
  vi.unstubAllEnvs()
})

function makeStubTool(name: string) {
  return defineTool({
    name,
    description: `Test stub tool for ${name}`,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
      render: () => [{ type: 'text', text: `ok:${name}` }],
    },
    execute: async () => ({ ok: true }),
  })
}

async function createCompanionHarness() {
  const rootDir = await mkdtemp(join(tmpdir(), 'avenlo-superagent-gov-'))
  cleanup.push(async () => {
    closeAllCompanionCoreDbs()
    if (!resolve(rootDir).startsWith(resolve(tmpdir()) + sep + 'avenlo-superagent-gov-')) {
      throw new Error('unexpected cleanup path')
    }
    await rm(rootDir, { recursive: true, force: true })
  })
  vi.stubEnv('DSH_HOME', rootDir)

  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await ctx.plugin(TestSessionQueryEngine)
  await ctx.plugin(PluginState)
  const adapter = new ScriptedUsageAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin(companion)
  const loop = await mountAgentLoopTestHarness(ctx)
  return { ctx, adapter, loop }
}

function makeAssistantMessageEvent(
  seq: number,
  turn: number,
  step: number,
  usage?: TokenUsage,
): SessionEvent<'assistant/message'> {
  return {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'reply' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: usage === undefined ? [] : [{ type: 'chunk', time: 1_700_000_000_000 + seq, chunk: { type: 'usage', usage } }],
      ...(usage === undefined ? {} : { usage }),
    },
  }
}

function makeAssistantAttemptEvent(
  seq: number,
  turn: number,
  step: number,
  usage: TokenUsage,
): SessionEvent<'assistant/attempt'> {
  return {
    type: 'assistant/attempt',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: {
      turn,
      step,
      stream: [{ type: 'chunk', time: 1_700_000_000_000 + seq, chunk: { type: 'usage', usage } }],
    },
  }
}

function makeRetryStartedEvent(seq: number, turn: number, step: number, retry = 1): SessionEvent {
  // Build a typed runtime event matching `llm/retry-started` without depending on optional `dsh-llm-retry`.
  const raw: {
    type: string
    seq: ReturnType<typeof SessionSeq>
    time: number
    data: { retryId: string; turn: number; step: number; retry: number }
  } = {
    type: 'llm/retry-started',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: { retryId: `retry-${String(seq)}`, turn, step, retry },
  }
  return raw as SessionEvent
}

describe('subagent role tool isolation', () => {
  it('blocks all companion/pet/qq/widget/voice tools on subagents while preserving memory_propose, coding tools, and root sessions', async () => {
    const { ctx, loop } = await createCompanionHarness()

    // Register all non-delegated tools globally plus coding/search/memory_propose tools.
    const preservedTools = [
      'avenlo_memory_propose',
      'read',
      'edit',
      'grep',
      'glob',
      'bash',
      'web_search',
      'subagent',
    ] as const

    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (name === 'avenlo_voice_hangup') continue // test late registration below
      ctx.tools.register(makeStubTool(name))
    }
    for (const name of preservedTools) {
      ctx.tools.register(makeStubTool(name))
    }

    const root = await loop.create(SessionId('gov-root-1'), { provider: 'mock', model: 'mock' })
    const childHandle = await ctx.agents.create({
      sessionId: SessionId('gov-sub-1'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
    })

    // Subagent cannot see any registered non-delegated tool.
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (name === 'avenlo_voice_hangup') continue
      expect(ctx.tools.get(name, childHandle.agent), `subagent should hide ${name}`).toBeUndefined()
    }
    // Preserved memory_propose and coding/search/subagent tools remain visible to the subagent.
    for (const name of preservedTools) {
      expect(ctx.tools.get(name, childHandle.agent), `subagent should keep ${name}`).toBeDefined()
    }
    // Root session has zero impact and keeps every tool.
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (name === 'avenlo_voice_hangup') continue
      expect(ctx.tools.get(name, root), `root should keep ${name}`).toBeDefined()
    }
    for (const name of preservedTools) {
      expect(ctx.tools.get(name, root), `root should keep ${name}`).toBeDefined()
    }

    // Late global registration of a non-delegated tool is also immediately blocked on live subagents via tools/change.
    ctx.tools.register(makeStubTool('avenlo_voice_hangup'))
    expect(ctx.tools.get('avenlo_voice_hangup', childHandle.agent)).toBeUndefined()
    expect(ctx.tools.get('avenlo_voice_hangup', root)).toBeDefined()

    await childHandle.dispose()
  })

  it('isolates already-live subagents on install, cleans up disposers on agent/disposed, and degrades safely without restrict()', async () => {
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    ctx.tools.register(makeStubTool('avenlo_qq_send'))
    ctx.tools.register(makeStubTool('avenlo_memory_propose'))

    const root = await loop.create(SessionId('prelive-root'), { provider: 'mock', model: 'mock' })
    const childHandle = await ctx.agents.create({
      sessionId: SessionId('prelive-sub'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
    })

    // Before installing governance, child sees global tool.
    expect(ctx.tools.get('avenlo_qq_send', childHandle.agent)).toBeDefined()

    const governance = installSuperAgentGovernance(ctx)
    expect(ctx.tools.get('avenlo_qq_send', childHandle.agent)).toBeUndefined()
    expect(ctx.tools.get('avenlo_memory_propose', childHandle.agent)).toBeDefined()
    expect(ctx.tools.get('avenlo_qq_send', root)).toBeDefined()
    expect(governance.toolIsolation.trackedCount()).toBe(1)

    await childHandle.dispose()
    expect(governance.toolIsolation.trackedCount()).toBe(0)

    // Minimal mock agent without tools.restrict degrades cleanly without throwing.
    const isolation = new SubagentToolIsolation()
    const minimalSubagent = {
      id: SessionId('mock-sub'),
      session: { id: SessionId('mock-sub'), header: { origin: 'subagent' } },
      ctx: {},
    } as Agent
    await expect(isolation.applyToAgent(minimalSubagent)).resolves.toBeUndefined()
    expect(isolation.trackedCount()).toBe(0)

    // Mock agent with restrict-only tool port invokes restrict({ deny }) and cleans up disposer on release.
    const disposeSpy = vi.fn()
    const restrictSpy = vi.fn(() => disposeSpy)
    const mockRestrictCtx = new Context()
    cleanup.push(() => mockRestrictCtx.fiber.dispose())
    mockRestrictCtx.reflect.provide('tools', { restrict: restrictSpy })
    const mockRestrictSubagent = {
      id: SessionId('mock-sub-restrict'),
      session: { id: SessionId('mock-sub-restrict'), header: { origin: 'subagent' } },
      ctx: mockRestrictCtx,
    } as Agent
    await isolation.applyToAgent(mockRestrictSubagent)
    expect(restrictSpy).toHaveBeenCalledTimes(1)
    expect(restrictSpy).toHaveBeenCalledWith({ deny: [...SUBAGENT_NON_DELEGATED_TOOLS] })
    expect(isolation.trackedCount()).toBe(1)

    isolation.releaseAgent(mockRestrictSubagent)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(isolation.trackedCount()).toBe(0)
  })

  it('caches non-restrictable agent-scoped tools so repeated tools/change events never re-invoke restrict()', async () => {
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const governance = installSuperAgentGovernance(ctx)

    const root = await loop.create(SessionId('scoped-cache-root'), { provider: 'mock', model: 'mock' })
    const childHandle = await ctx.agents.create({
      sessionId: SessionId('scoped-cache-sub'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
    })

    const restrictSpy = vi.spyOn(childHandle.agent.ctx.tools, 'restrict')
    // Register a non-delegated tool on the child's OWN scope (non-global, so restrict rejects it).
    childHandle.agent.ctx.tools.register(makeStubTool('avenlo_companion_get'))
    expect(restrictSpy).toHaveBeenCalledTimes(1)

    // Subsequent unrelated tools/change events must NOT retry restrict() on the cached agent-scoped tool.
    ctx.tools.register(makeStubTool('read'))
    ctx.tools.register(makeStubTool('grep'))
    ctx.tools.register(makeStubTool('bash'))
    expect(restrictSpy).toHaveBeenCalledTimes(1)

    // If a global non-delegated tool registers later, restrict() still applies to that global tool once.
    ctx.tools.register(makeStubTool('avenlo_qq_send'))
    expect(restrictSpy).toHaveBeenCalledTimes(2)
    expect(ctx.tools.get('avenlo_qq_send', childHandle.agent)).toBeUndefined()

    await childHandle.dispose()
    expect(governance.toolIsolation.trackedCount()).toBe(0)
  })

  it('preserves the exact parent toolset on forked subagents (KV-Cache parity) while stripping fresh spawned subagents', async () => {
    const { ctx, adapter, loop } = await createCompanionHarness()

    const preservedTools = ['avenlo_memory_propose', 'read', 'edit', 'grep', 'bash'] as const
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (name === 'avenlo_voice_hangup') continue
      ctx.tools.register(makeStubTool(name))
    }
    for (const name of preservedTools) {
      ctx.tools.register(makeStubTool(name))
    }

    const root = await loop.create(SessionId('fork-gov-root'), { provider: 'mock', model: 'mock' })
    adapter.enqueue(root.session.id, { kind: 'text', text: 'parent turn 1 done' })
    root.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await root.whenIdle()

    const turnEnd = root.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd).toBeDefined()

    // Seeded fork child (`isSeeded: true`, exact mirror of `SubagentManager` fork path after completed turns).
    const forkData = await root.session.readonlyView().fork(SessionId('fork-gov-child'), {
      at: turnEnd!.seq,
      meta: { origin: 'subagent', parentSession: root.session.id },
    })
    const forkHandle = await ctx.agents.createFromData(forkData, {
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    // Fresh non-fork spawned child (`isSeeded: false`).
    const spawnHandle = await ctx.agents.create({
      sessionId: SessionId('spawn-gov-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
    })

    // Fresh non-fork grandchild spawned under the forked child MUST still be stripped.
    const grandchildSpawnHandle = await ctx.agents.create({
      sessionId: SessionId('spawn-gov-grandchild'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: forkHandle.agent.session.id },
    })

    expect(isForkedSubagent(root, ctx)).toBe(false)
    expect(isForkedSubagent(forkHandle.agent, ctx)).toBe(true)
    expect(isForkedSubagent(spawnHandle.agent, ctx)).toBe(false)
    expect(isForkedSubagent(grandchildSpawnHandle.agent, ctx)).toBe(false)

    const toolNames = (agent: Agent) => ctx.tools.getAll(agent).map(tool => tool.name).sort()
    expect(toolNames(forkHandle.agent)).toEqual(toolNames(root))
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (name === 'avenlo_voice_hangup') continue
      expect(ctx.tools.get(name, forkHandle.agent), `forked subagent should keep ${name}`).toBeDefined()
      expect(ctx.tools.get(name, spawnHandle.agent), `spawned subagent should hide ${name}`).toBeUndefined()
      expect(ctx.tools.get(name, grandchildSpawnHandle.agent), `spawned grandchild should hide ${name}`).toBeUndefined()
    }

    // Late global registration keeps parity on forked subagent while blocking spawned children.
    ctx.tools.register(makeStubTool('avenlo_voice_hangup'))
    expect(toolNames(forkHandle.agent)).toEqual(toolNames(root))
    expect(ctx.tools.get('avenlo_voice_hangup', forkHandle.agent)).toBeDefined()
    expect(ctx.tools.get('avenlo_voice_hangup', spawnHandle.agent)).toBeUndefined()
    expect(ctx.tools.get('avenlo_voice_hangup', grandchildSpawnHandle.agent)).toBeUndefined()

    await grandchildSpawnHandle.dispose()
    await spawnHandle.dispose()
    await forkHandle.dispose()
  })

  it.each(['before creation', 'after creation'])('recognizes turn-1 forked subagents when governance loads %s', async (installTime) => {
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const providers = new Map<string, { readonly inheritsParentContext: boolean }>([
      ['fork', { inheritsParentContext: true }],
      ['spawn', { inheritsParentContext: false }],
    ])
    ctx.reflect.provide('subagents', {
      getProvider: (name: string) => providers.get(name),
    })
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      ctx.tools.register(makeStubTool(name))
    }
    ctx.tools.register(makeStubTool('read'))

    const initialGovernance = installTime === 'before creation' ? installSuperAgentGovernance(ctx) : undefined
    const root = await loop.create(SessionId('turn1-root'), { provider: 'mock', model: 'mock' })

    const appendDescriptor = (session: object, provider: string, label: string): void => {
      const fn: unknown = Reflect.get(session, 'append')
      if (typeof fn === 'function') {
        Reflect.apply(fn, session, ['subagent/descriptor', { version: 3, mode: 'continuable', provider, label }])
      }
    }

    // Turn-1 fork: `isSeeded` is false (no completed turn yet), but own `subagent/descriptor` names a fork provider.
    const turn1Fork = await ctx.agents.create({
      sessionId: SessionId('turn1-fork'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
      setup: (_childCtx, child) => { appendDescriptor(child.session, 'fork', 'turn-1 fork') },
    })
    const turn1Spawn = await ctx.agents.create({
      sessionId: SessionId('turn1-spawn'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
      setup: (_childCtx, child) => { appendDescriptor(child.session, 'spawn', 'turn-1 spawn') },
    })

    expect(turn1Fork.agent.session.header.isSeeded).toBe(false)
    expect(isForkedSubagent(turn1Fork.agent, ctx, 'fork')).toBe(true)
    expect(isForkedSubagent(turn1Spawn.agent, ctx, 'spawn')).toBe(false)
    const readForkEvents = vi.spyOn(turn1Fork.agent.session, 'readEvents')
    const governance = initialGovernance ?? installSuperAgentGovernance(ctx)
    await vi.waitFor(() => { expect(governance.toolIsolation.trackedCount()).toBe(1) })
    if (initialGovernance === undefined) expect(readForkEvents).toHaveBeenCalledOnce()

    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      expect(ctx.tools.get(name, turn1Fork.agent), `turn-1 fork should keep ${name}`).toBeDefined()
      expect(ctx.tools.get(name, turn1Spawn.agent), `turn-1 spawn should hide ${name}`).toBeUndefined()
    }
    expect(ctx.tools.get('read', turn1Spawn.agent)).toBeDefined()

    await turn1Spawn.dispose()
    await turn1Fork.dispose()
    expect(governance.toolIsolation.trackedCount()).toBe(0)
  })
})

describe('output token budget pool', () => {
  it('parses trailing unit-suffixed (+1k/+500k/+1.5m) or budget:+<n> directives and rejects bare numbers/diffs', () => {
    expect(parseOutputBudgetDirective('+1k')).toBe(MIN_OUTPUT_BUDGET_TOKENS)
    expect(parseOutputBudgetDirective('+500k')).toBe(500_000)
    expect(parseOutputBudgetDirective('重构并补齐测试 +1m')).toBe(1_000_000)
    expect(parseOutputBudgetDirective('深入分析 +250K')).toBe(250_000)
    expect(parseOutputBudgetDirective('长程调研 +1.5m  ')).toBe(1_500_000)
    expect(parseOutputBudgetDirective('精确小数 +0.29m')).toBe(290_000)
    expect(parseOutputBudgetDirective('显式前缀 budget:+1000')).toBe(MIN_OUTPUT_BUDGET_TOKENS)
    expect(parseOutputBudgetDirective('显式单位前缀 BUDGET:+500k')).toBe(500_000)
    expect(parseOutputBudgetDirective('最大值 +100M')).toBe(MAX_OUTPUT_BUDGET_TOKENS)
    expect(parseOutputBudgetDirective('带尾零小数 +1.5000k')).toBe(1_500)

    // Bare integers / diffs / offsets / ports must NEVER hijack the budget pool.
    expect(parseOutputBudgetDirective('offset +4096')).toBeUndefined()
    expect(parseOutputBudgetDirective('port +8080')).toBeUndefined()
    expect(parseOutputBudgetDirective('diff\n+2048')).toBeUndefined()
    expect(parseOutputBudgetDirective('diff line\n+2048\n')).toBeUndefined()
    expect(parseOutputBudgetDirective('最小值 +1000')).toBeUndefined()

    expect(parseOutputBudgetDirective('')).toBeUndefined()
    expect(parseOutputBudgetDirective('普通对话没有指令')).toBeUndefined()
    expect(parseOutputBudgetDirective('低于下限 budget:+999')).toBeUndefined()
    expect(parseOutputBudgetDirective('零预算 +0k')).toBeUndefined()
    expect(parseOutputBudgetDirective('超过上限 +100.1m')).toBeUndefined()
    expect(parseOutputBudgetDirective('非整数 token budget:+1.5')).toBeUndefined()
    expect(parseOutputBudgetDirective('非整数 k +1.2345k')).toBeUndefined()
    expect(parseOutputBudgetDirective('+500k 后面还有文字')).toBeUndefined()
    expect(parseOutputBudgetDirective('紧贴字符foo+500k')).toBeUndefined()
    expect(parseOutputBudgetDirective('紧贴前缀foobudget:+1000')).toBeUndefined()
    expect(parseOutputBudgetDirective('不支持单位 +500g')).toBeUndefined()
    expect(parseOutputBudgetDirective('溢出 +999999999999m')).toBeUndefined()
  })

  it('reclaims disposed subagents across 520 sequential runs, keeps surviving child-515 alive after root disposal, and leaks zero entries', () => {
    let clock = 1_700_000_000_000
    const liveSessions = new Set<string>(['root-seq'])
    const manager = new OutputBudgetPoolManager({
      now: () => ++clock,
      isSessionLive: id => liveSessions.has(id),
    })

    const rootSession: BudgetSessionLike = { id: 'root-seq', header: {} }
    manager.setPool(rootSession.id, 100_000, 'msg-seq-root')

    // Sequentially create, spend tokens on, and dispose 520 subagents while keeping child-515 alive.
    let child515!: BudgetSessionLike
    for (let i = 0; i < 520; i += 1) {
      const id = `child-${String(i)}`
      const child: BudgetSessionLike = { id, header: { origin: 'subagent', parentSession: SessionId('root-seq') } }
      liveSessions.add(id)
      manager.attachSession(child)
      manager.observeSessionEvent(child, makeAssistantMessageEvent(1, 1, 1, { inputTokens: 10, outputTokens: 10 }))
      if (i === 515) {
        child515 = child
      } else {
        liveSessions.delete(id)
        manager.handleSessionDisposed(id)
      }
    }

    // Dead children were reclaimed immediately: attachedSessionIds never bloated to 512, yet usedTokens stayed intact.
    const snapBeforeRootDispose = manager.getSnapshot('root-seq')
    expect(snapBeforeRootDispose).toBeDefined()
    expect(snapBeforeRootDispose?.attachedSessionIds).toEqual(['root-seq', 'child-515'])
    expect(snapBeforeRootDispose?.usedTokens).toBe(5_200)
    expect(manager.trackedSessionMappingCount()).toBe(2)

    // Root disposes while child-515 is STILL running -> pool MUST survive for child-515!
    liveSessions.delete('root-seq')
    manager.handleSessionDisposed('root-seq')
    expect(manager.getSnapshot('child-515')).toMatchObject({
      rootSessionId: 'root-seq',
      usedTokens: 5_200,
      exhausted: false,
    })

    // Surviving child-515 continues accounting against the preserved pool.
    manager.observeSessionEvent(child515, makeAssistantMessageEvent(2, 1, 2, { inputTokens: 20, outputTokens: 80 }))
    expect(manager.getSnapshot('child-515')?.usedTokens).toBe(5_280)

    // Once child-515 finishes and disposes, pool clears completely with zero sessionToRoot leaks.
    liveSessions.delete('child-515')
    manager.handleSessionDisposed('child-515')
    expect(manager.getSnapshot('root-seq')).toBeUndefined()
    expect(manager.getSnapshot('child-515')).toBeUndefined()
    expect(manager.trackedSessionMappingCount()).toBe(0)

    manager.dispose()
  })

  it('shares one pool across two-level nested subagents, deduplicates same-seq replays, and rolls back on llm/retry-started', () => {
    let clock = 1_700_000_000_000
    const manager = new OutputBudgetPoolManager({ now: () => ++clock })
    const events: OutputBudgetChangeEvent[] = []
    const unsubscribe = manager.subscribe((event) => { events.push(event) })

    const rootSession: BudgetSessionLike = { id: 'root-1', header: {} }
    const childSession: BudgetSessionLike = { id: 'child-1', header: { origin: 'subagent', parentSession: SessionId('root-1') } }
    const grandChildSession: BudgetSessionLike = { id: 'grandchild-1', header: { origin: 'subagent', parentSessionId: 'child-1' } }

    // Create pool from root directive.
    manager.setPool(rootSession.id, 1_500, 'msg-root-1')
    expect(manager.attachSession(childSession)?.attachedSessionIds).toEqual(['root-1', 'child-1'])
    expect(manager.attachSession(grandChildSession)?.attachedSessionIds).toEqual(['root-1', 'child-1', 'grandchild-1'])

    // Subagent user message with +5m must NEVER create or reset a pool.
    manager.observeSessionEvent(childSession, {
      type: 'user/message',
      seq: SessionSeq(1),
      time: clock,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: '子任务 +5m' }], source: { kind: 'user' } }),
    })
    expect(manager.getSnapshot('root-1')?.limitTokens).toBe(1_500)

    // Root spends 300 tokens at seq 2.
    manager.observeSessionEvent(rootSession, makeAssistantMessageEvent(2, 1, 1, { inputTokens: 100, outputTokens: 300 }))
    expect(manager.getSnapshot('root-1')).toMatchObject({
      rootSessionId: 'root-1',
      limitTokens: 1_500,
      usedTokens: 300,
      remainingTokens: 1_200,
      exhausted: false,
    })

    // Replaying identical seq 2 (or older seq 1) is strictly idempotent.
    manager.observeSessionEvent(rootSession, makeAssistantMessageEvent(2, 1, 1, { inputTokens: 100, outputTokens: 300 }))
    manager.observeSessionEvent(rootSession, makeAssistantMessageEvent(1, 1, 1, { inputTokens: 100, outputTokens: 300 }))
    expect(manager.getSnapshot('root-1')?.usedTokens).toBe(300)

    // Grandchild records a failed attempt sample (400 tokens) then rolls back on llm/retry-started.
    manager.observeSessionEvent(grandChildSession, makeAssistantAttemptEvent(2, 1, 1, { inputTokens: 80, outputTokens: 400 }))
    expect(manager.getSnapshot('grandchild-1')?.usedTokens).toBe(700)

    manager.observeSessionEvent(grandChildSession, makeRetryStartedEvent(3, 1, 1, 1))
    expect(manager.getSnapshot('grandchild-1')?.usedTokens).toBe(300)
    expect(manager.getSnapshot('root-1')?.remainingTokens).toBe(1_200)

    // Replaying the same llm/retry-started seq is idempotent.
    manager.observeSessionEvent(grandChildSession, makeRetryStartedEvent(3, 1, 1, 1))
    expect(manager.getSnapshot('root-1')?.usedTokens).toBe(300)

    // Grandchild retry succeeds with 350 tokens -> shared pool reaches 650.
    manager.observeSessionEvent(grandChildSession, makeAssistantMessageEvent(4, 1, 1, { inputTokens: 80, outputTokens: 350 }))
    expect(manager.getSnapshot('root-1')?.usedTokens).toBe(650)

    // Unrelated retry-started for a different step does not roll back step 1.
    manager.observeSessionEvent(grandChildSession, makeRetryStartedEvent(5, 2, 1, 1))
    expect(manager.getSnapshot('root-1')?.usedTokens).toBe(650)

    // Child spends 900 tokens -> shared pool reaches 1550 (>= 1500, exhausted).
    manager.observeSessionEvent(childSession, makeAssistantMessageEvent(3, 1, 1, { inputTokens: 50, outputTokens: 900 }))
    expect(manager.getSnapshot('child-1')).toMatchObject({
      rootSessionId: 'root-1',
      limitTokens: 1_500,
      usedTokens: 1_550,
      remainingTokens: 0,
      exhausted: true,
    })

    // Clearing pool unbinds root, child, and grandchild and notifies subscribers.
    expect(manager.clearPool('root-1')).toBe(true)
    expect(manager.getSnapshot('root-1')).toBeUndefined()
    expect(manager.getSnapshot('child-1')).toBeUndefined()
    expect(manager.getSnapshot('grandchild-1')).toBeUndefined()
    expect(events.at(-1)).toEqual({ rootSessionId: 'root-1', snapshot: undefined })

    unsubscribe()
    manager.dispose()
  })

  it('cleanly intercepts exhausted turns in agent/pre-step without breaking tool_call_id pairs or polluting system prompts', async () => {
    const { ctx, adapter, loop } = await createCompanionHarness()

    const root = await loop.create(SessionId('budget-live-root'), { provider: 'mock', model: 'mock' })
    const childHandle = await ctx.agents.create({
      sessionId: SessionId('budget-live-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: root.session.id },
    })

    // Register a tool whose execution also runs the child subagent to exhaust the shared 1000-token pool.
    ctx.tools.register(defineTool({
      name: 'delegate_echo',
      description: 'Run a delegated child turn and return summary text',
      parameters: { prompt: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', properties: { childDone: { type: 'boolean', required: true } }, additionalProperties: false },
        render: () => [{ type: 'text', text: 'child finished' }],
      },
      execute: async ({ prompt }) => {
        adapter.enqueue(childHandle.agent.session.id, {
          kind: 'text',
          text: `child saw: ${prompt}`,
          usage: { inputTokens: 120, outputTokens: 450, cacheReadTokens: 60 },
        })
        childHandle.agent.followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }))
        await childHandle.agent.whenIdle()
        return { childDone: true }
      },
    }))

    // Step 1 on root calls delegate_echo (spends 600 output tokens); child spends 450 -> shared total 1050 >= 1000.
    // Step 2 on root must be blocked at agent/pre-step before hitting the LLM again.
    adapter.enqueue(
      root.session.id,
      {
        kind: 'tool-call',
        callId: 'budget-call-1',
        name: 'delegate_echo',
        args: { prompt: 'subtask' },
        usage: { inputTokens: 200, outputTokens: 600, cacheReadTokens: 100 },
      },
      {
        kind: 'text',
        text: 'MUST NOT BE GENERATED',
        usage: { inputTokens: 100, outputTokens: 999 },
      },
    )

    const errors: unknown[] = []
    ctx.on('agent/error', ({ agent, error }) => {
      if (agent === root) errors.push(error)
    })

    root.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我执行任务 +1k' }],
      source: { kind: 'user' },
    }))
    await root.whenIdle()

    // Root made ONLY 1 LLM call (step 2 was blocked before calling adapter.stream).
    const rootRequests = adapter.requests.filter(req => req.sessionId === root.session.id)
    expect(rootRequests).toHaveLength(1)
    // System prompt was never polluted with dynamic budget counters.
    const serializedMessages = JSON.stringify(rootRequests[0]?.messages ?? [])
    expect(serializedMessages).not.toContain('OutputBudget')
    expect(serializedMessages).not.toContain('remainingTokens')

    // Shared pool snapshot reflects root (600) + child (450) = 1050 >= 1000.
    expect(ctx.avenloOutputBudget.getSnapshot(root.session.id)).toMatchObject({
      rootSessionId: root.session.id,
      limitTokens: 1_000,
      usedTokens: 1_050,
      remainingTokens: 0,
      exhausted: true,
    })
    expect(ctx.avenloOutputBudget.getSnapshot(childHandle.agent.session.id)?.rootSessionId).toBe(root.session.id)

    // agent/error received OutputBudgetExceededError and turn/end recorded structured OUTPUT_BUDGET_EXCEEDED.
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(OutputBudgetExceededError)
    const rootEvents = root.session.snapshotEvents()
    const turnEnd = rootEvents.findLast(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' && turnEnd.data.reason).toMatchObject({
      kind: 'error',
      error: { code: OUTPUT_BUDGET_EXCEEDED_CODE },
    })

    // Step 1's tool/call and tool/result remain cleanly balanced (zero orphaned tool_call_id).
    const toolCalls = rootEvents.filter(event => event.type === 'tool/call')
    const toolResults = rootEvents.filter(event => event.type === 'tool/result')
    expect(toolCalls).toHaveLength(1)
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.type === 'tool/result' ? toolResults[0].data.message.source.callId : undefined)
      .toBe(ToolCallId('budget-call-1'))

    // Further subagent work is also blocked immediately before calling the LLM.
    const childErrors: unknown[] = []
    ctx.on('agent/error', ({ agent, error }) => {
      if (agent === childHandle.agent) childErrors.push(error)
    })
    const childRequestsBefore = adapter.requests.filter(req => req.sessionId === childHandle.agent.session.id).length
    childHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '不应该继续执行' }],
      source: { kind: 'user' },
    }))
    await childHandle.agent.whenIdle()
    expect(adapter.requests.filter(req => req.sessionId === childHandle.agent.session.id)).toHaveLength(childRequestsBefore)
    expect(childErrors[0]).toBeInstanceOf(OutputBudgetExceededError)

    // A new root message with a fresh directive (budget:+2000) resets the exhausted pool and unblocks immediately.
    expect(adapter.pendingCount(root.session.id)).toBe(1) // Step 2 sentinel was never consumed.
    adapter.clear(root.session.id)
    adapter.enqueue(root.session.id, {
      kind: 'text',
      text: 'resumed with refreshed budget',
      usage: { inputTokens: 100, outputTokens: 120, cacheReadTokens: 80 },
    })
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '重新分配额度 budget:+2000' }],
      source: { kind: 'user' },
    }))
    await root.whenIdle()
    expect(adapter.requests.filter(req => req.sessionId === root.session.id)).toHaveLength(2)
    expect(ctx.avenloOutputBudget.getSnapshot(root.session.id)).toMatchObject({
      rootSessionId: root.session.id,
      limitTokens: 2_000,
      usedTokens: 120,
      remainingTokens: 1_880,
      exhausted: false,
    })

    // Clearing the pool removes it and leaves subsequent turns unconstrained.
    expect(ctx.avenloOutputBudget.clearPool(root.session.id)).toBe(true)
    expect(ctx.avenloOutputBudget.getSnapshot(root.session.id)).toBeUndefined()
    adapter.enqueue(root.session.id, {
      kind: 'text',
      text: 'resumed after clear',
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 80 },
    })
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '继续吧' }],
      source: { kind: 'user' },
    }))
    await root.whenIdle()
    expect(adapter.requests.filter(req => req.sessionId === root.session.id)).toHaveLength(3)

    await childHandle.dispose()
  })
})

describe('real cacheReadTokens-weighted KV-Cache telemetry', () => {
  it('distinguishes unknown provider cache fields (hitRate: null) from true 0% hits and computes token-weighted hitRate', () => {
    const telemetry = new KvCacheTelemetry({ maxSessions: 4, now: () => 1_700_000_000_000 })

    // Untracked session returns unknown/null.
    expect(telemetry.getSessionCacheStats('missing')).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 0,
      hitRate: null,
      status: 'unknown',
    })

    // Provider omits cacheReadTokens & cacheWriteTokens -> unknown (hitRate: null), NOT 0%.
    const unknownStats = telemetry.recordUsage('sess-unknown', { inputTokens: 1_000, outputTokens: 200 }, 1)
    expect(unknownStats).toMatchObject({
      uncachedInputTokens: 1_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 200,
      trackedSteps: 0,
      unknownCacheSteps: 1,
      hitRate: null,
      status: 'unknown',
    })

    // Provider explicitly reports cacheReadTokens: 0 -> true 0% measured hit rate.
    const zeroHitStats = telemetry.recordUsage('sess-zero', { inputTokens: 1_000, cacheReadTokens: 0, outputTokens: 100 }, 1)
    expect(zeroHitStats).toMatchObject({
      trackedSteps: 1,
      unknownCacheSteps: 0,
      hitRate: 0,
      status: 'measured',
    })

    // Token-weighted hit rate across unequal step sizes:
    // Step 1: 200 uncached, 0 read, 0 write (0% on 200 tokens)
    // Step 2: 100 uncached, 1620 read, 80 write (90% on 1800 tokens)
    // Weighted hitRate = 1620 / (300 + 1620 + 80) = 1620 / 2000 = 0.81 (NOT unweighted 0.45!).
    telemetry.recordUsage('sess-weighted', { inputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 }, 1)
    const weighted = telemetry.recordUsage('sess-weighted', { inputTokens: 100, cacheReadTokens: 1_620, cacheWriteTokens: 80, outputTokens: 120 }, 2)
    expect(weighted).toMatchObject({
      uncachedInputTokens: 300,
      cacheReadTokens: 1_620,
      cacheWriteTokens: 80,
      outputTokens: 170,
      trackedSteps: 2,
      unknownCacheSteps: 0,
      status: 'measured',
    })
    expect(weighted.hitRate).toBeCloseTo(0.81, 10)

    // Same seq replay is idempotent.
    const replayed = telemetry.recordUsage('sess-weighted', { inputTokens: 100, cacheReadTokens: 1_620, cacheWriteTokens: 80, outputTokens: 120 }, 2)
    expect(replayed.trackedSteps).toBe(2)
    expect(replayed.cacheReadTokens).toBe(1_620)

    // Mixed unknown + measured steps: unknown step does not dilute measured cache hit denominator.
    telemetry.recordUsage('sess-mixed', { inputTokens: 5_000, outputTokens: 100 }, 1)
    const mixed = telemetry.recordUsage('sess-mixed', { inputTokens: 200, cacheReadTokens: 800, outputTokens: 50 }, 2)
    expect(mixed).toMatchObject({
      uncachedInputTokens: 5_200,
      cacheReadTokens: 800,
      trackedSteps: 1,
      unknownCacheSteps: 1,
      status: 'partial',
    })
    expect(mixed.hitRate).toBeCloseTo(0.8, 10)

    // Contradictory totalTokens cannot establish a cache-hit denominator.
    const contradictory = telemetry.recordUsage(
      'sess-bad-total',
      { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 50, totalTokens: 200 },
      1,
    )
    expect(contradictory).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 1,
      hitRate: null,
      status: 'unknown',
    })

    // Reset releases memory cleanly.
    expect(telemetry.hasSession('sess-weighted')).toBe(true)
    expect(telemetry.reset('sess-weighted')).toBe(true)
    expect(telemetry.hasSession('sess-weighted')).toBe(false)
    expect(telemetry.getSessionCacheStats('sess-weighted').hitRate).toBeNull()

    // Bounded LRU evicts oldest session once maxSessions is exceeded.
    telemetry.recordUsage('lru-1', { inputTokens: 10, cacheReadTokens: 10, outputTokens: 5 })
    telemetry.recordUsage('lru-2', { inputTokens: 10, cacheReadTokens: 10, outputTokens: 5 })
    telemetry.recordUsage('lru-3', { inputTokens: 10, cacheReadTokens: 10, outputTokens: 5 })
    expect(telemetry.trackedSessionCount()).toBeLessThanOrEqual(4)
  })

  it('records live assistant/message cache usage via avenloCompanion.kvCacheStats and frees memory on session disposal', async () => {
    const { ctx, adapter } = await createCompanionHarness()
    const handle = await ctx.agents.create({
      sessionId: SessionId('kv-live-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    adapter.enqueue(
      handle.agent.session.id,
      {
        kind: 'text',
        text: 'cold turn',
        usage: { inputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40 },
      },
      {
        kind: 'text',
        text: 'warm turn',
        usage: { inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 60 },
      },
    )

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '第一轮' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    expect(ctx.avenloCompanion.kvCacheStats(handle.agent.session.id)).toMatchObject({
      uncachedInputTokens: 1_000,
      cacheReadTokens: 0,
      trackedSteps: 1,
      unknownCacheSteps: 0,
      hitRate: 0,
      status: 'measured',
    })

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '第二轮' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const afterWarm = ctx.avenloCompanion.kvCacheStats(handle.agent.session.id)
    expect(afterWarm).toMatchObject({
      uncachedInputTokens: 1_200,
      cacheReadTokens: 800,
      outputTokens: 100,
      trackedSteps: 2,
      unknownCacheSteps: 0,
      status: 'measured',
    })
    expect(afterWarm.hitRate).toBeCloseTo(0.4, 10)

    // Disposal frees per-session telemetry entry cleanly.
    await handle.dispose()
    expect(ctx.avenloCompanion.kvCacheStats(handle.agent.session.id)).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 0,
      hitRate: null,
      status: 'unknown',
    })
  })

  it('reports exact 0.475 (47.5%) weighted hitRate for cold 0-hit + warm 9500-hit steps and reconciles llm-pi-ai omitted 0-hit steps without inflating to 0.95', () => {
    const telemetry = new KvCacheTelemetry({ maxSessions: 8, now: () => 1_700_000_000_000 })

    // 1. Explicit cacheReadTokens: 0 cold start + warm hit -> exact 9500 / (10000 + 500 + 9500) = 0.475 (NOT 0.95)
    telemetry.recordUsage('sess-explicit-0', { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 100 }, 1)
    const explicitStats = telemetry.recordUsage(
      'sess-explicit-0',
      { inputTokens: 500, cacheReadTokens: 9_500, outputTokens: 100 },
      2,
    )
    expect(explicitStats).toMatchObject({
      uncachedInputTokens: 10_500,
      cacheReadTokens: 9_500,
      trackedSteps: 2,
      unknownCacheSteps: 0,
      status: 'measured',
    })
    expect(explicitStats.hitRate).toBeCloseTo(0.475, 10)

    // 2. Live llm-pi-ai assistant/message events: pi-ai omits cacheReadTokens on 0-hit cold starts & busts
    const makePiAiEvent = (
      seq: number,
      usage: TokenUsage,
      route: { readonly provider: string; readonly model: string; readonly api?: string },
    ): SessionEvent => ({
      type: 'assistant/message',
      seq: SessionSeq(seq),
      time: 1_700_000_000_000 + seq * 1_000,
      surfaceOp: 'append',
      data: {
        turn: seq,
        step: 1,
        stream: [],
        usage,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'ok' }],
          source: {
            provider: route.provider,
            model: route.model,
            replayState: {
              response: {
                kind: 'pi-ai',
                version: 2,
                api: route.api ?? 'openai-completions',
                provider: route.provider,
                model: route.model,
                stopReason: 'stop',
              },
              blocks: [{ type: 'text' }],
            },
          },
        }),
      },
    })

    const piSession = { id: SessionId('sess-pi-ai-reconcile') }
    const deepseekRoute = { provider: 'deepseek', model: 'deepseek-chat', api: 'openai-completions' }

    // Step 1 (cold start via llm-pi-ai): cacheReadTokens omitted -> stays honest 'unknown' until route proves cache reporting
    const afterCold = telemetry.observeSessionEvent(
      piSession,
      makePiAiEvent(1, { inputTokens: 10_000, outputTokens: 100, totalTokens: 10_100 }, deepseekRoute),
    )
    expect(afterCold).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 1,
      hitRate: null,
      status: 'unknown',
    })

    // Step 2 (warm hit on same pi-ai route): reconciles Step 1's omitted 0-hit -> exact 0.475 (47.5%), NOT 0.95!
    const afterWarm = telemetry.observeSessionEvent(
      piSession,
      makePiAiEvent(2, { inputTokens: 500, cacheReadTokens: 9_500, outputTokens: 100, totalTokens: 10_100 }, deepseekRoute),
    )
    expect(afterWarm).toMatchObject({
      uncachedInputTokens: 10_500,
      cacheReadTokens: 9_500,
      trackedSteps: 2,
      unknownCacheSteps: 0,
      status: 'measured',
    })
    expect(afterWarm?.hitRate).toBeCloseTo(0.475, 10)

    // Step 3 (cache bust on same proven pi-ai route): omitted cacheReadTokens counts immediately as 0-hit!
    const afterBust = telemetry.observeSessionEvent(
      piSession,
      makePiAiEvent(3, { inputTokens: 10_000, outputTokens: 100, totalTokens: 10_100 }, deepseekRoute),
    )
    expect(afterBust).toMatchObject({
      uncachedInputTokens: 20_500,
      cacheReadTokens: 9_500,
      trackedSteps: 3,
      unknownCacheSteps: 0,
      status: 'measured',
    })
    expect(afterBust?.hitRate).toBeCloseTo(9_500 / 30_000, 10)

    // Step 4 (switch to a different non-caching provider/model): does NOT assume 0-hit for unmeasured route
    const afterSwitch = telemetry.observeSessionEvent(
      piSession,
      makePiAiEvent(4, { inputTokens: 5_000, outputTokens: 100, totalTokens: 5_100 }, { provider: 'local', model: 'llama3' }),
    )
    expect(afterSwitch).toMatchObject({
      trackedSteps: 3,
      unknownCacheSteps: 1,
      status: 'partial',
    })
    expect(afterSwitch?.hitRate).toBeCloseTo(9_500 / 30_000, 10)

    // 3. Non-caching pi-ai provider that never reports cache fields stays 'unknown' (hitRate: null), never fabricates 0%
    const nonCachingSession = { id: SessionId('sess-pi-ai-no-cache') }
    const localRoute = { provider: 'local', model: 'llama3' }
    telemetry.observeSessionEvent(
      nonCachingSession,
      makePiAiEvent(1, { inputTokens: 2_000, outputTokens: 50, totalTokens: 2_050 }, localRoute),
    )
    const noCacheStats = telemetry.observeSessionEvent(
      nonCachingSession,
      makePiAiEvent(2, { inputTokens: 2_500, outputTokens: 60, totalTokens: 2_560 }, localRoute),
    )
    expect(noCacheStats).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 2,
      hitRate: null,
      status: 'unknown',
    })

    // 4. Unaccounted positive gap (missing cacheWriteTokens when totalTokens > input + cacheRead + output) stays 'unknown'
    const missingWriteStats = telemetry.recordUsage(
      'sess-missing-cache-write',
      { inputTokens: 800, cacheReadTokens: 200, outputTokens: 100, totalTokens: 1_300 },
      1,
    )
    expect(missingWriteStats).toMatchObject({
      trackedSteps: 0,
      unknownCacheSteps: 1,
      hitRate: null,
      status: 'unknown',
    })

    // 5. Cold steps on a pi-ai route are NOT retroactively flushed by an ambiguous cacheReadTokens: 0 step
    const ambigSession = { id: SessionId('sess-pi-ai-ambig-zero') }
    const ambigRoute = { provider: 'custom', model: 'm-zero', api: 'openai-completions' }
    telemetry.observeSessionEvent(
      ambigSession,
      makePiAiEvent(1, { inputTokens: 2_000, outputTokens: 50, totalTokens: 2_050 }, ambigRoute),
    )
    const afterZero = telemetry.observeSessionEvent(
      ambigSession,
      makePiAiEvent(2, { inputTokens: 2_000, cacheReadTokens: 0, outputTokens: 50, totalTokens: 2_050 }, ambigRoute),
    )
    expect(afterZero).toMatchObject({
      trackedSteps: 1,
      unknownCacheSteps: 1,
      status: 'partial',
    })
  })
})
