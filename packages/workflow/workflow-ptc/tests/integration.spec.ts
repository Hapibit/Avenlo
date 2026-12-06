import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeParentBinding } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { STRUCTURED_OUTPUT_TOOL } from '@deepseek-ai/dsh-subagent'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as subagentTool from '@deepseek-ai/dsh-tool-subagent'
import SubagentModelSelectionConfig from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
import PtcWorkflowEngine from '../src/index.ts'
import { mountPtcRuntime } from './setup.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

async function setup(
  script: Script,
  selection?: { enabled: boolean; allowedModels: { provider: string; model: string }[]; direct?: boolean },
  suppliedAdapter?: MockAdapter,
) {
  const ctx = new Context()
  const adapter = suppliedAdapter ?? new MockAdapter(script)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const { cwd } = await mountPtcRuntime(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const spawnFiber = await ctx.plugin(spawn, { providerName: 'spawn' })
  await ctx.plugin(PtcWorkflowEngine, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  let binding: ScopeParentBinding | undefined
  let parent
  if (selection === undefined) {
    parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' }, { cwd })
  } else {
    await ctx.plugin(SubagentModelSelectionConfig, { enabled: selection.enabled, allowedModels: selection.allowedModels })
    const preset = createScope(ctx, { preset: 'workflow-selection' })
    if (selection.direct !== true) {
      await preset.ctx.plugin(subagentTool, { provider: 'spawn', modelSelectionSettings: true })
    }
    const handle = await ctx.agents.create({
      sessionId: SessionId('parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd },
      async setup(agentCtx, agent) {
        binding = bindScopeParent(scopeOf(agentCtx)!, scopeOf(preset.ctx)!)
        if (selection.direct === true) {
          const fiber = preset.ctx.inject(subagentTool.inject, runtimeCtx =>
            subagentTool.apply(runtimeCtx, { provider: 'spawn', modelSelectionSettings: true }, agent.session))
          await fiber.await()
        }
      },
    })
    parent = handle.agent
  }
  return { ctx, parent, adapter, binding, spawnFiber }
}

describe('dsh-workflow-ptc over the real in-process stack', () => {
  it('rejects an explicit child route when the Session has no model-selection authority', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('unexpected child')])
    const children: string[] = []
    ctx.on('subagent/start', (child) => { children.push(child.id) })
    const run = ctx.workflowEngine.start({
      meta: { name: 'unauthorized-route', description: 'reject an unapproved route' },
      script: 'return await agent("work", { provider: "mock", model: "mock" })',
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(children).toEqual([])
      expect(adapter.requests).toHaveLength(0)
    } finally {
      await run.dispose()
    }
  })

  it('uses the Session allowlist for explicit and partially inherited child routes', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('allowed child')], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    })
    const lookups = vi.spyOn(adapter, 'resolveModel')
    const children: string[] = []
    ctx.on('subagent/start', (child) => { children.push(child.id) })
    const allowed = ctx.workflowEngine.start({
      meta: { name: 'allowed-route', description: 'run an allowed child' },
      script: 'return await agent("work", { model: "allowed" })',
      parent,
    })
    try {
      await expect(allowed.result).resolves.toMatchObject({ stopReason: 'completed', value: 'allowed child' })
      expect(adapter.requests).toHaveLength(1)
      expect(adapter.requests[0]).toMatchObject({ provider: 'mock', model: 'allowed' })
      expect(children).toHaveLength(1)
    } finally {
      await allowed.dispose()
    }
    const lookupCount = lookups.mock.calls.length
    expect(lookupCount).toBeGreaterThan(0)
    const denied = ctx.workflowEngine.start({
      meta: { name: 'denied-route', description: 'reject an unlisted child' },
      script: 'return await agent("work", { provider: "mock", model: "other" })',
      parent,
    })
    try {
      const result = await denied.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('not allowed')
      expect(adapter.requests).toHaveLength(1)
      expect(lookups).toHaveBeenCalledTimes(lookupCount)
      expect(children).toHaveLength(1)
    } finally {
      await denied.dispose()
    }
  })

  it('keeps a run\'s captured policy but rejects a new run after a preset switch', async () => {
    const { ctx, parent, adapter, binding } = await setup([textResponse('captured child')], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    })
    const captured = ctx.workflowEngine.start({
      meta: { name: 'captured-preset', description: 'use the policy captured at run start' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    const other = createScope(ctx, { preset: 'fixed-route' })
    binding!.rebind(scopeOf(other.ctx)!)
    try {
      await expect(captured.result).resolves.toMatchObject({ stopReason: 'completed', value: 'captured child' })
      expect(adapter.requests).toHaveLength(1)
    } finally {
      await captured.dispose()
    }
    const run = ctx.workflowEngine.start({
      meta: { name: 'fixed-preset', description: 'reject a route after switching preset' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(adapter.requests).toHaveLength(1)
    } finally {
      await run.dispose()
    }
  })

  it('rejects a saved route when model selection is disabled for the Session', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('unexpected child')], {
      enabled: false,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    })
    const lookups = vi.spyOn(adapter, 'resolveModel')
    const run = ctx.workflowEngine.start({
      meta: { name: 'disabled-route', description: 'respect the disabled user setting' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(adapter.requests).toHaveLength(0)
      expect(lookups).not.toHaveBeenCalled()
    } finally {
      await run.dispose()
    }
  })

  it('does not borrow another live Session\'s model-selection policy', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('unexpected child')], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    })
    const other = await ctx.agentLoop.create(SessionId('other'), { provider: 'mock', model: 'mock' }, {
      cwd: ctx.workingDirectory.get(parent.session),
    })
    const run = ctx.workflowEngine.start({
      meta: { name: 'other-session', description: 'keep selection authority in its Session' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent: other,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(adapter.requests).toHaveLength(0)
    } finally {
      await run.dispose()
    }
  })

  it('does not use an ancestor tool\'s authority after a same-name scope override', async () => {
    const { ctx, parent, adapter } = await setup([textResponse('unexpected child')], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
      direct: true,
    })
    const inherited = ctx.tools.get('subagent', parent)
    if (inherited === undefined) throw new Error('expected a selectable ancestor tool')
    const removeOverride = parent.ctx.tools.register({ ...inherited, description: 'Scoped replacement' })
    const run = ctx.workflowEngine.start({
      meta: { name: 'shadowed-tool', description: 'reject authority from a hidden tool' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(adapter.requests).toHaveLength(0)
    } finally {
      removeOverride()
      await run.dispose()
    }
  })

  it('keeps concurrent authorized child routes separate during preflight', async () => {
    const bothEntered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const adapter = new MockAdapter([textResponse('first child'), textResponse('second child')])
    let lookups = 0
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => {
      lookups += 1
      if (lookups === 2) bothEntered.resolve(undefined)
      await release.promise
      return { provider, id: model, name: model }
    })
    const { ctx, parent } = await setup([], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'first' }, { provider: 'mock', model: 'second' }],
    }, adapter)
    const run = ctx.workflowEngine.start({
      meta: { name: 'parallel-routes', description: 'keep concurrent child routes distinct' },
      script: 'return await parallel([() => agent("one", { model: "first" }), () => agent("two", { model: "second" })])',
      parent,
    })
    try {
      await Promise.race([
        bothEntered.promise,
        run.result.then((result) => { throw new Error(`workflow settled before both route lookups: ${result.error}`) }),
      ])
      release.resolve(undefined)
      const result = await run.result
      expect(result.stopReason).toBe('completed')
      expect(adapter.requests.map(request => request.model).sort()).toEqual(['first', 'second'])
      expect(result.value).toEqual(expect.arrayContaining(['first child', 'second child']))
    } finally {
      release.resolve(undefined)
      await run.dispose()
    }
  }, 20_000)

  it('rejects an allowed route before child publication when the LLM adapter cannot resolve it', async () => {
    const adapter = new MockAdapter([textResponse('unexpected child')])
    vi.spyOn(adapter, 'resolveModel').mockRejectedValue(new Error('route unavailable'))
    const { ctx, parent } = await setup([], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    }, adapter)
    const children: string[] = []
    ctx.on('subagent/start', (child) => { children.push(child.id) })
    const run = ctx.workflowEngine.start({
      meta: { name: 'unresolvable-route', description: 'reject a route before starting a child' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('route unavailable')
      expect(children).toEqual([])
      expect(adapter.requests).toHaveLength(0)
    } finally {
      await run.dispose()
    }
  })

  it('does not start a child if its backend changes during route preflight', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const adapter = new MockAdapter([textResponse('unexpected child')])
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => {
      entered.resolve(undefined)
      await release.promise
      return { provider, id: model, name: model }
    })
    const { ctx, parent, spawnFiber } = await setup([], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    }, adapter)
    const children: string[] = []
    ctx.on('subagent/start', (child) => { children.push(child.id) })
    const run = ctx.workflowEngine.start({
      meta: { name: 'backend-changed', description: 'reject a replaced child backend' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      await entered.promise
      await spawnFiber.dispose()
      await ctx.plugin(spawn, { providerName: 'spawn' })
      release.resolve(undefined)
      const result = await run.result
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('changed while resolving')
      expect(children).toEqual([])
      expect(adapter.requests).toHaveLength(0)
    } finally {
      release.resolve(undefined)
      await run.dispose()
    }
  })

  it('cancels route preflight without publishing a child', async () => {
    const entered = Promise.withResolvers<undefined>()
    const adapter = new MockAdapter([textResponse('unexpected child')])
    vi.spyOn(adapter, 'resolveModel').mockImplementation((_provider, _model, ...extra: [AbortSignal?]) => {
      const signal = extra[0]
      if (signal === undefined) return Promise.reject(new Error('missing preflight signal'))
      entered.resolve(undefined)
      return new Promise((_resolve, reject) => {
        const cancelled = (): void => {
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new Error('Workflow fixture cancelled', { cause: reason }))
        }
        if (signal.aborted) cancelled()
        else signal.addEventListener('abort', cancelled, { once: true })
      })
    })
    const { ctx, parent } = await setup([], {
      enabled: true,
      allowedModels: [{ provider: 'mock', model: 'allowed' }],
    }, adapter)
    const children: string[] = []
    ctx.on('subagent/start', (child) => { children.push(child.id) })
    const run = ctx.workflowEngine.start({
      meta: { name: 'cancel-preflight', description: 'cancel before child startup' },
      script: 'return await agent("work", { provider: "mock", model: "allowed" })',
      parent,
    })
    try {
      await entered.promise
      run.cancel('test cancellation')
      await expect(run.result).resolves.toMatchObject({ stopReason: 'cancelled' })
      expect(children).toEqual([])
      expect(adapter.requests).toHaveLength(0)
    } finally {
      await run.dispose()
    }
  })

  it('runs a two-stage workflow: a plain child, then a schema child through the structured runtime', async () => {
    const { ctx, parent } = await setup([
      textResponse('the file list is a.ts'),
      toolCallResponse('c1', STRUCTURED_OUTPUT_TOOL, { verdict: 'real', confidence: 0.9 }),
    ])
    const childIds: string[] = []
    const parentFollowup = vi.spyOn(parent, 'followup')
    const parentSteer = vi.spyOn(parent, 'steer')
    const published = new Set<string>()
    ctx.on('subagent/start', (child) => { published.add(child.id) })
    ctx.on('workflow/agent-start', (_info, agent) => {
      expect(published.has(agent.childId)).toBe(true)
      childIds.push(agent.childId)
    })
    const run = ctx.workflowEngine.start({
      meta: { name: 'integration', description: 'plain + structured children' },
      script: `phase('Read')
const prose = await agent('read the repo')
phase('Judge')
const judged = await agent('judge: ' + prose, {
  schema: { type: 'object', properties: { verdict: { type: 'string', enum: ['real', 'bogus'] }, confidence: { type: 'number' } }, required: ['verdict'] },
})
return { prose, verdict: judged.verdict, confidence: judged.confidence }`,
      parent,
    })
    const result = await run.result
    expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
    expect(result.value).toEqual({ prose: 'the file list is a.ts', verdict: 'real', confidence: 0.9 })
    expect(result.agentsStarted).toBe(2)
    await run.dispose()
    expect(parentFollowup).not.toHaveBeenCalled()
    expect(parentSteer).not.toHaveBeenCalled()
    expect(parent.session.snapshotEvents()
      .filter(event => event.type === 'subagent/catalog')
      .map(event => ({ id: event.data.childId, mode: event.data.mode })))
      .toEqual(childIds.map(id => ({ id, mode: 'continuable' })))
    // Both children were disposed to quiescence — no live child agents remain.
    expect(childIds.length).toBe(2)
    for (const childId of childIds) {
      expect(ctx.agents.get(SessionId(childId))).toBeUndefined()
    }
  })

  it('a child that fails against its schema (nudges exhausted) reaches the script as null', async () => {
    const { ctx, parent } = await setup([
      textResponse('prose only'),
      textResponse('still prose after the nudge'),
    ])
    const run = ctx.workflowEngine.start({
      meta: { name: 'null-path', description: 'schema failure maps to null' },
      script: `const judged = await agent('judge it', { schema: { type: 'object', properties: { v: { type: 'string' } } } })
return { got: judged === null ? 'null' : 'value' }`,
      parent,
    })
    const result = await run.result
    expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
    expect(result.value).toEqual({ got: 'null' })
    await run.dispose()
  })

  it('pairs published children with workflow progress after a progress burst', async () => {
    const { ctx, parent } = await setup([textResponse('child complete')])
    const logs: string[] = []
    const published = new Set<string>()
    const starts: string[] = []
    ctx.on('subagent/start', (child) => { published.add(child.id) })
    ctx.on('workflow/log', (_info, message) => { logs.push(message) })
    ctx.on('workflow/agent-start', (_info, child) => {
      expect(published.has(child.childId)).toBe(true)
      starts.push(child.childId)
    })
    const run = ctx.workflowEngine.start({
      meta: { name: 'progress-burst', description: 'ordered progress and child visibility' },
      script: 'for (let index = 0; index < 200; index++) log(String(index)); return await agent("finish")',
      parent,
    })
    try {
      await expect(run.result).resolves.toMatchObject({ value: 'child complete', stopReason: 'completed', agentsStarted: 1 })
      expect(logs).toEqual(Array.from({ length: 200 }, (_, index) => String(index)))
      expect(starts).toHaveLength(1)
      expect(ctx.agents.get(SessionId(starts[0]!))).toBeUndefined()
    } finally {
      await run.dispose()
    }
  })
})
