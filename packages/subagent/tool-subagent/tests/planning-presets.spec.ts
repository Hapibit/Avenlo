import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader, { Group } from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PlanModeController from '@deepseek-ai/dsh-plan-mode'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ToolSubagent from '../src/index.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) {
    const suffix = relative(tmpdir(), root)
    if (isAbsolute(suffix) || suffix.startsWith('..') || !suffix.startsWith('dsh-plan-presets-')) {
      throw new Error('refusing to remove a directory outside this test\'s temporary roots')
    }
    await rm(root, { recursive: true, force: true })
  }
})

/** Hold a real Loop request open without contacting a model provider. */
class HangingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'waiting' }
    await new Promise<void>((_resolve, reject) => {
      const abort = (): void => { reject(new Error('aborted')) }
      if (options.signal?.aborted) abort()
      else options.signal?.addEventListener('abort', abort, { once: true })
    })
  }
}

/** An isolated Plan service owned by one actual preset Loader group. */
function planningRow() {
  return {
    id: 'planning', name: 'cordis:group', group: true,
    isolate: { planMode: true as const },
    config: [{ id: 'plan-mode', name: 'cordis:planMode', config: { section: 'Plan without writes.' } }],
  }
}

/** A real filesystem writer registered inside its preset scope. */
function filesystemRow() {
  return { id: 'tool-fs', name: 'cordis:toolFs', config: { read: false, readImage: false, write: true, edit: false } }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-plan-presets-'))
  roots.push(root)
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  ctx.loader.builtins.planMode = PlanModeController
  ctx.loader.builtins.toolFs = ToolFs
  ctx.loader.builtins.subagentTool = ToolSubagent
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'planning-parent' })
  await ctx.agentPresets.register({ id: 'independent', plugins: [filesystemRow()] })
  await ctx.agentPresets.register({ id: 'independent-plan', plugins: [planningRow(), filesystemRow()] })
  await ctx.agentPresets.register({
    id: 'planning-parent',
    plugins: [
      planningRow(),
      filesystemRow(),
      {
        id: 'subagent', name: 'cordis:subagentTool',
        config: { provider: 'spawn', allowedAgentPresets: ['independent', 'independent-plan'] },
      },
    ],
  })
  const adapter = new HangingAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const handle = await ctx.agents.create({
    sessionId: SessionId('planning-parent'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { cwd: workspace },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'planning-parent') },
  })
  const parent = handle.agent
  const plan = ctx.agentPresets.serviceFor(parent, 'planMode')
  if (plan === undefined) throw new Error('parent preset did not mount its Plan service')
  return { ctx, adapter, parent, plan, workspace }
}

function write(ctx: Context, agent: Agent, filePath: string) {
  return ctx.agents.withInitiator(agent, () => ctx.tools.execute({
    name: 'write', arguments: { file_path: filePath, content: 'synthetic test data' },
    agent, callId: ToolCallId(`write-${filePath}`), signal: new AbortController().signal,
  }))
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath)
    return true
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function delegateIndependent(ctx: Context, parent: Agent) {
  return ctx.agents.withInitiator(parent, () => ctx.tools.execute({
    name: 'subagent',
    arguments: { description: 'independent child', prompt: 'Inspect the task.', agent_preset: 'independent' },
    agent: parent, callId: ToolCallId('independent-plan-start'), signal: new AbortController().signal,
  }))
}

function delegateInherited(ctx: Context, parent: Agent) {
  return ctx.agents.withInitiator(parent, () => ctx.tools.execute({
    name: 'subagent',
    arguments: { description: 'inherited child', prompt: 'Inspect the task.' },
    agent: parent, callId: ToolCallId('inherited-plan-start'), signal: new AbortController().signal,
  }))
}

describe('planning across real Loader preset isolation', () => {
  it('starts the same independent preset outside planning', async () => {
    const { ctx, adapter, parent } = await setup()
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue.' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const result = await delegateIndependent(ctx, parent)
    expect(result.isError).toBe(false)
    if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value)
      || typeof result.value.subagentId !== 'string') throw new Error('subagent did not return its child identity')
    const child = ctx.agents.get(SessionId(result.value.subagentId))
    expect(child).toBeDefined()
    expect(child?.session).not.toBe(parent.session)
    expect(child !== undefined && ctx.agents.isOwnedBy(child.id, parent)).toBe(true)
  })

  it('rejects a new independently composed child while the parent is planning', async () => {
    const { ctx, adapter, parent, plan } = await setup()
    expect(ctx.get('planMode')).toBeUndefined()
    expect(parent.ctx.get('planMode')).toBeUndefined()
    expect(ctx.tools.get('subagent', parent)).toBeDefined()
    expect(plan.set(parent, true)).toBe('committed')
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Plan the task.' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const result = await delegateIndependent(ctx, parent)

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(/plan/i)
    expect(ctx.agents.list()).toEqual([parent])
  })

  it('allows a child to inherit the planning parent\'s preset', async () => {
    const { ctx, adapter, parent, plan } = await setup()
    expect(plan.set(parent, true)).toBe('committed')
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Plan the task.' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const result = await delegateInherited(ctx, parent)
    expect(result.isError).toBe(false)
    if (result.isError || typeof result.value !== 'object' || result.value === null || Array.isArray(result.value)
      || typeof result.value.subagentId !== 'string') throw new Error('subagent did not return its child identity')
    const child = ctx.agents.get(SessionId(result.value.subagentId))
    expect(child).toBeDefined()
    expect(child !== undefined && ctx.agents.isOwnedBy(child.id, parent)).toBe(true)
    expect(child !== undefined && ctx.agentPresets.composedPreset(child.ctx)).toBe('planning-parent')
  })

  it.each([
    { preset: 'independent', oldPlan: false },
    { preset: 'independent', oldPlan: true },
    { preset: 'independent-plan', oldPlan: false },
  ] as const)('does not restrict an unrelated $preset root with old Plan=$oldPlan', async ({ preset, oldPlan }) => {
    const { ctx, parent, plan, workspace } = await setup()
    const handle = await ctx.agents.create({
      sessionId: SessionId('unrelated-root'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: workspace },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) },
    })
    if (oldPlan) handle.agent.session.append('plan/mode', { active: true })
    if (preset === 'independent') expect(ctx.agentPresets.serviceFor(handle.agent, 'planMode')).toBeUndefined()
    expect(plan.set(parent, true)).toBe('committed')
    const filePath = join(workspace, 'unrelated-root.txt')
    const result = await write(ctx, handle.agent, filePath)
    expect({ isError: result.isError, fileCreated: await fileExists(filePath) })
      .toEqual({ isError: false, fileCreated: true })
    expect(ctx.agents.isOwnedBy(handle.agent.id, parent)).toBe(false)
  })

  it.each([
    { preset: 'independent', selection: 'committed' },
    { preset: 'independent', selection: 'pending' },
    { preset: 'independent-plan', selection: 'committed' },
    { preset: 'independent-plan', selection: 'pending' },
    { preset: 'inherited', selection: 'pending' },
  ] as const)('restricts an existing $preset child when parent planning is $selection', async ({ preset, selection }) => {
    const { ctx, adapter, parent, plan, workspace } = await setup()
    const activation = await ctx.agents.withInitiator(parent, () => ctx.subagents.startActivation({
      provider: 'spawn', label: 'independent child', delivery: 'caller',
      request: {
        parent, cwd: workspace, prompt: [{ type: 'text', text: 'Inspect the task.' }],
        ...preset === 'inherited' ? {} : { agentPreset: preset },
      },
      signal: new AbortController().signal,
    }))
    const child = ctx.agents.get(activation.childId)
    if (child === undefined) throw new Error('the child was not published')
    expect(child.session).not.toBe(parent.session)
    expect(ctx.agents.isOwnedBy(child.id, parent)).toBe(true)
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })

    const controlPath = join(workspace, 'before-plan.txt')
    expect((await write(ctx, child, controlPath)).isError).toBe(false)
    expect(await readFile(controlPath, 'utf8')).toBe('synthetic test data')

    if (selection === 'pending') {
      parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue.' }], source: { kind: 'user' } }))
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    }
    expect(plan.set(parent, true)).toBe(selection === 'pending' ? 'queued' : 'committed')
    if (preset === 'independent-plan') {
      const childPlan = ctx.agentPresets.serviceFor(child, 'planMode')
      expect(childPlan).toBeDefined()
      expect(childPlan).not.toBe(plan)
      expect(childPlan?.get(child).active).toBe(false)
    }

    const blockedPath = join(workspace, 'during-plan.txt')
    const result = await write(ctx, child, blockedPath)
    const fileCreated = await fileExists(blockedPath)
    expect({ isError: result.isError, fileCreated }).toEqual({ isError: true, fileCreated: false })
    expect(ctx.agents.isOwnedBy(child.id, parent)).toBe(true)
    await activation.dispose()
  })

  it('keeps an independent child\'s own Plan selection after its parent exits', async () => {
    const { ctx, adapter, parent, plan, workspace } = await setup()
    const activation = await ctx.agents.withInitiator(parent, () => ctx.subagents.startActivation({
      provider: 'spawn', label: 'independent child', delivery: 'caller',
      request: {
        parent, cwd: workspace, prompt: [{ type: 'text', text: 'Inspect the task.' }], agentPreset: 'independent-plan',
      },
      signal: new AbortController().signal,
    }))
    const child = ctx.agents.get(activation.childId)
    if (child === undefined) throw new Error('the child was not published')
    const childPlan = ctx.agentPresets.serviceFor(child, 'planMode')
    if (childPlan === undefined || childPlan === plan) throw new Error('child did not mount its own Plan service')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    expect(childPlan.set(child, true)).toBe('queued')
    expect(plan.set(parent, true)).toBe('committed')
    expect(plan.set(parent, false)).toBe('committed')

    expect(plan.get(parent).active).toBe(false)
    expect(childPlan.get(child)).toEqual({ active: false, pending: true })
    const blockedPath = join(workspace, 'child-own-plan.txt')
    const result = await write(ctx, child, blockedPath)
    const fileCreated = await fileExists(blockedPath)
    expect({ isError: result.isError, fileCreated }).toEqual({ isError: true, fileCreated: false })
    expect(ctx.agents.isOwnedBy(child.id, parent)).toBe(true)
    await activation.dispose()
  })
})
