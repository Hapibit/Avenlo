import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildObservationToolDefinitions, type ObservationToolControllerContract } from '../src/tools-schemas.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function makeStubController(): {
  controller: ObservationToolControllerContract
  performBrowserAction: ReturnType<typeof vi.fn<ObservationToolControllerContract['performBrowserAction']>>
  publishVisualAnnotation: ReturnType<typeof vi.fn<NonNullable<ObservationToolControllerContract['publishVisualAnnotation']>>>
  replayDesktopSkill: ReturnType<typeof vi.fn<ObservationToolControllerContract['replayDesktopSkill']>>
} {
  const performBrowserAction = vi.fn<ObservationToolControllerContract['performBrowserAction']>(async (_agent, req) => ({
    toolName: req.toolName,
    ok: true,
    output: { url: 'https://example.com' },
  }))
  const publishVisualAnnotation = vi.fn<NonNullable<ObservationToolControllerContract['publishVisualAnnotation']>>(
    (_agent, args) => ({ ok: true, action: 'annotate', x: args.x, y: args.y }),
  )
  const replayDesktopSkill = vi.fn<ObservationToolControllerContract['replayDesktopSkill']>(async (_agent, input) => ({
    ok: true,
    skillId: input.skillId,
    completedSteps: 1,
    totalSteps: 1,
    status: 'completed' as const,
    stepResults: [],
    elapsedMs: 1,
  }))

  const controller = {
    supportsZoom: () => true,
    supportsControlActions: () => true,
    getExtensions: () => ({
      getBrowserLane: () => ({ id: 'stub-cdp', execute: vi.fn() }),
      getSkillStore: () => ({ list: vi.fn(), get: vi.fn(), save: vi.fn(), remove: vi.fn() }),
      getL1Connectors: () => [],
    }),
    observeWindows: vi.fn(async () => ({
      sessionId: 's',
      updatedAt: new Date().toISOString(),
      windows: [],
    })),
    observeScreenWithAttachment: vi.fn(async () => ({
      snapshot: { sessionId: 's', updatedAt: new Date().toISOString(), windows: [] },
    })),
    zoomScreen: vi.fn(async () => ({
      zoomId: 'z1',
      target: 'screen',
      pid: 1,
      windowId: '1',
      fromZoom: true as const,
      untrustedUiWarning: 'untrusted',
    })),
    clearSession: vi.fn(() => ({ cleared: true as const, sessionId: 's' })),
    performControlAction: vi.fn(async () => ({
      ok: true,
      action: 'click',
      target: 'screen',
      executedAt: new Date().toISOString(),
    })),
    publishVisualAnnotation,
    performBrowserAction,
    listDesktopSkills: vi.fn(async () => ({ count: 0, skills: [] })),
    saveDesktopSkill: vi.fn(async () => ({
      id: 'sk',
      name: 'sk',
      description: 'sk',
      steps: [],
      parameters: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })),
    replayDesktopSkill,
    executeL1Connector: vi.fn(async () => ({ lane: 'gui_fallback' as const })),
  } as unknown as ObservationToolControllerContract
  return { controller, performBrowserAction, publishVisualAnnotation, replayDesktopSkill }
}

describe('poteto-v2 observation tool schema & plan-mode audit fixes', () => {
  it('P0-2: avenlo_browser_act permits get_browser_state in Plan Mode, marks it concurrency-safe, and supports toolName alias', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-schema-browser'), { provider: 'mock', model: 'mock' })
    const { controller, performBrowserAction } = makeStubController()
    const defs = buildObservationToolDefinitions(agent, controller, new AbortController().signal)
    for (const def of defs) agent.ctx.tools.register(def)

    const browserTool = agent.ctx.tools.get('avenlo_browser_act', agent)
    expect(typeof browserTool?.planAccess).toBe('function')
    if (typeof browserTool?.planAccess === 'function') {
      expect(browserTool.planAccess({ tool_name: 'get_browser_state' })).toBe('read')
      expect(browserTool.planAccess({ toolName: 'get_browser_state' })).toBe('read')
      expect(browserTool.planAccess({ tool_name: 'browser_click' })).toBeUndefined()
    }
    expect(typeof browserTool?.isConcurrencySafe).toBe('function')
    if (typeof browserTool?.isConcurrencySafe === 'function') {
      expect(browserTool.isConcurrencySafe({ tool_name: 'get_browser_state' })).toBe(true)
      expect(browserTool.isConcurrencySafe({ toolName: 'get_browser_state' })).toBe(true)
      expect(browserTool.isConcurrencySafe({ tool_name: 'browser_click' })).toBe(false)
    }

    agent.ctx.tools.isReadOnly = () => true
    const sig = new AbortController().signal

    // get_browser_state MUST work in Plan Mode
    const readRes = await agent.ctx.tools.execute({
      name: 'avenlo_browser_act',
      callId: ToolCallId('obs-browser-read-1'),
      arguments: { tool_name: 'get_browser_state' },
      agent,
      signal: sig,
    })
    expect(readRes.isError).toBe(false)
    expect(performBrowserAction).toHaveBeenCalledTimes(1)
    expect(performBrowserAction.mock.calls[0]?.[1]).toEqual({ toolName: 'get_browser_state', args: {} })

    // camelCase toolName alias MUST also work
    const aliasRes = await agent.ctx.tools.execute({
      name: 'avenlo_browser_act',
      callId: ToolCallId('obs-browser-read-2'),
      arguments: { toolName: 'get_browser_state' },
      agent,
      signal: sig,
    })
    expect(aliasRes.isError).toBe(false)
    expect(performBrowserAction).toHaveBeenCalledTimes(2)
    expect(performBrowserAction.mock.calls[1]?.[1]).toEqual({ toolName: 'get_browser_state', args: {} })

    // Mutating browser action MUST STILL be blocked in Plan Mode
    const writeRes = await agent.ctx.tools.execute({
      name: 'avenlo_browser_act',
      callId: ToolCallId('obs-browser-write-1'),
      arguments: { tool_name: 'browser_click', args: { selector: '#submit' } },
      agent,
      signal: sig,
    })
    expect(writeRes.isError).toBe(true)
  })

  it('P1-4: avenlo_observe_act allows annotate in Plan Mode, rejects unknown annotate keys, and omits annotate-only keys from batch steps', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-schema-annotate'), { provider: 'mock', model: 'mock' })
    const { controller, publishVisualAnnotation } = makeStubController()
    const defs = buildObservationToolDefinitions(agent, controller, new AbortController().signal)
    for (const def of defs) agent.ctx.tools.register(def)

    const actTool = agent.ctx.tools.get('avenlo_observe_act', agent)
    expect(typeof actTool?.planAccess).toBe('function')
    if (typeof actTool?.planAccess === 'function') {
      expect(actTool.planAccess({ action: 'annotate', x: 100, y: 200 })).toBe('read')
      expect(actTool.planAccess({ action: 'click', x: 100, y: 200 })).toBeUndefined()
    }

    // Batch steps.items.properties MUST NOT advertise annotation_* or from_x / from_y
    type StepSchema = { items?: { properties?: Record<string, unknown> } }
    const actParams = actTool?.parameters as { properties?: Record<string, StepSchema> } | undefined
    const stepProps = actParams?.properties?.steps?.items?.properties ?? {}
    for (const forbidden of ['annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note', 'from_x', 'from_y']) {
      expect(Object.hasOwn(stepProps, forbidden), `steps.items.properties must not expose ${forbidden}`).toBe(false)
    }

    // Plan Mode allows click-through annotate (zero OS input)
    agent.ctx.tools.isReadOnly = () => true
    const sig = new AbortController().signal
    const annotateRes = await agent.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-annotate-plan-1'),
      arguments: { action: 'annotate', x: 300, y: 400, annotation_shape: 'circle', annotation_note: '点击这里' },
      agent,
      signal: sig,
    })
    expect(annotateRes.isError).toBe(false)
    expect(publishVisualAnnotation).toHaveBeenCalledTimes(1)

    // Unknown key on annotate MUST be rejected
    const badKeyRes = await agent.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-annotate-bad-1'),
      arguments: { action: 'annotate', x: 300, y: 400, bogus_param: true },
      agent,
      signal: sig,
    })
    expect(badKeyRes.isError).toBe(true)

    // Mutating click MUST STILL be blocked in Plan Mode
    const clickRes = await agent.ctx.tools.execute({
      name: 'avenlo_observe_act',
      callId: ToolCallId('obs-click-plan-1'),
      arguments: { action: 'click', x: 300, y: 400 },
      agent,
      signal: sig,
    })
    expect(clickRes.isError).toBe(true)
  })

  it('P2-7 & P2-9: declares instruction on avenlo_observe_zoom and supports skillId camelCase alias on avenlo_observe_replay_skill', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('obs-schema-aliases'), { provider: 'mock', model: 'mock' })
    const { controller, replayDesktopSkill } = makeStubController()
    const defs = buildObservationToolDefinitions(agent, controller, new AbortController().signal)
    for (const def of defs) agent.ctx.tools.register(def)

    const zoomTool = agent.ctx.tools.get('avenlo_observe_zoom', agent)
    const zoomProps = (zoomTool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
    expect(Object.hasOwn(zoomProps, 'instruction')).toBe(true)

    const sig = new AbortController().signal
    const replayRes = await agent.ctx.tools.execute({
      name: 'avenlo_observe_replay_skill',
      callId: ToolCallId('obs-replay-alias-1'),
      arguments: { skillId: 'open-wechat' },
      agent,
      signal: sig,
    })
    expect(replayRes.isError).toBe(false)
    expect(replayDesktopSkill).toHaveBeenCalledTimes(1)
    expect(replayDesktopSkill.mock.calls[0]?.[1]).toEqual({ skillId: 'open-wechat', params: {} })

    const conflictRes = await agent.ctx.tools.execute({
      name: 'avenlo_observe_replay_skill',
      callId: ToolCallId('obs-replay-conflict-1'),
      arguments: { skill_id: 'a', skillId: 'b' },
      agent,
      signal: sig,
    })
    expect(conflictRes.isError).toBe(true)
  })
})
