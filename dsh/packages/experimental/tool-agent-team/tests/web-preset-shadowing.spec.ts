import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { interpolate } from '../../../../vendor/loader/src/config/utils.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { bindScopeParent, scopeOf, createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import * as ToolSubagentListAgents from '@deepseek-ai/dsh-tool-subagent-control/list-agents'
import { RUN_CODE_NAME, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import * as ToolSubagent from '../../../subagent/tool-subagent/src/index.ts'
import SubagentModelSelectionSettings from '../../../subagent/tool-subagent/src/model-selection-settings.ts'
import TeamService from '../../agent-team/src/index.ts'
import * as toolTeam from '../src/index.ts'

const SIGNAL = new AbortController().signal
const BARE_DELEGATION_TOOLS = ['subagent', 'subagent_fork', 'list_subagent_models'] as const

const roots: string[] = []
const contexts = new Set<Context>()
let callCounter = 0

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

class FakePtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'

  resolve(request: import('@deepseek-ai/dsh-ptc-runtime').PtcRunRequest) {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
  }

  run(): Promise<import('@deepseek-ai/dsh-ptc-runtime').PtcRunResult> {
    return Promise.resolve({ logs: [] })
  }
}

interface PresetRow {
  id?: string
  name?: string
  disabled?: unknown
  config?: unknown
  insert?: PresetRow[]
}

function readDelegationGroupRows(preset: 'standard' | 'ptc' | 'cordis'): PresetRow[] {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url))
  const presetPath = resolve(packageRoot, `../../bundle/web-app/presets/${preset}.patch.yml`)
  const parsed = yaml.load(readFileSync(presetPath, 'utf8'), { schema: entryListSchema }) as PresetRow[]
  const queue = [...parsed]
  while (queue.length > 0) {
    const item = queue.shift()
    if (item === undefined) continue
    if (item.id === 'delegation' && Array.isArray(item.config)) return item.config as PresetRow[]
    if (Array.isArray(item.insert)) queue.push(...item.insert)
    if (Array.isArray(item.config)) queue.push(...item.config as PresetRow[])
    else if (typeof item.config === 'object' && item.config !== null && 'plugins' in item.config) {
      const plugins = (item.config as { plugins?: unknown }).plugins
      if (Array.isArray(plugins)) queue.push(...plugins as PresetRow[])
    }
  }
  return []
}

async function createBaseHost(presentationMode: 'native' | 'ptc' = 'native') {
  const ctx = new Context()
  contexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx, {
    ...presentationMode === 'ptc' ? { tools: { mode: 'ptc' } } : {},
  })
  if (presentationMode === 'ptc') {
    await ctx.plugin(FakePtcRuntime)
  }
  await mountWorkingDirectoryFixture(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-web-team-shadow-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const selectionConfig = await liveConfig(ctx, SubagentModelSelectionSettings)
  await selectionConfig.update({
    enabled: true,
    allowedModels: [{ provider: 'mock', model: 'mock' }],
  })
  const adapter = new MockAdapter([textResponse('teammate done'), 'hang', textResponse('grandchild done')])
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter }
}

async function createLeadInScope(ctx: Context, presetCtx: Context, id: string): Promise<Agent> {
  const sessionId = SessionId(id)
  const handle = await ctx.agents.create({
    sessionId,
    meta: {},
    agentOptions: { provider: 'mock', model: 'mock' },
    signal: SIGNAL,
    setup: (agentCtx) => {
      const childScope = scopeOf(agentCtx)
      const parentScope = scopeOf(presetCtx)
      if (childScope !== undefined && parentScope !== undefined) {
        bindScopeParent(childScope, parentScope)
      }
    },
  })
  return handle.agent
}

async function mountPresetDelegation(
  presetScope: Context,
  preset: 'standard' | 'ptc' | 'cordis',
) {
  const rows = readDelegationGroupRows(preset)
  for (const row of rows) {
    const disabled = Boolean(interpolate(presetScope, row.disabled))
    if (disabled) continue
    if (row.id === 'tool-subagent-control') await presetScope.plugin(ToolSubagentControl)
    else if (row.id === 'tool-subagent-list-agents') await presetScope.plugin(ToolSubagentListAgents)
    else if (row.id === 'tool-subagent') {
      await presetScope.plugin(ToolSubagent, {
        provider: 'spawn',
        toolName: 'subagent',
        modelSelectionSettings: true,
      })
    } else if (row.id === 'tool-subagent-fork') {
      await presetScope.plugin(ToolSubagent, {
        provider: 'fork',
        toolName: 'subagent_fork',
      })
    }
  }
}

async function assemblePrompt(ctx: Context, agent: Agent) {
  const scope = scopeOf(agent.ctx)
  if (scope === undefined) throw new Error('expected Agent scope')
  return await ctx.systemPrompt.assemble({ scope, agent })
}

async function executeTool(
  ctx: Context,
  agent: Agent,
  name: string,
  args: unknown,
  nestedPtc = false,
) {
  return await ctx.tools.execute({
    callId: ToolCallId(`shadow-call-${++callCounter}`),
    name,
    arguments: args,
    signal: SIGNAL,
    agent,
    ...nestedPtc ? { parent: Symbol('ptc-run-parent') as ToolExecutionToken } : {},
  })
}

function resultText(result: Awaited<ReturnType<typeof executeTool>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

afterEach(async () => {
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Web preset standalone subagent shadowing under Agent Teams', () => {
  it.each(['standard', 'ptc', 'cordis'] as const)(
    'omits bare subagent tools when %s preset mounts after agent-team-profile and keeps TeamRoster working',
    async (preset) => {
      const mode = preset === 'ptc' ? 'ptc' : 'native'
      const { ctx } = await createBaseHost(mode)
      await ctx.plugin(TeamService)
      await ctx.plugin(toolTeam)

      const presetScope = createScope(ctx, { preset })
      await mountPresetDelegation(presetScope.ctx, preset)

      const lead = await createLeadInScope(ctx, presetScope.ctx, `preset-after-team-${preset}`)

      const assembled = await assemblePrompt(ctx, lead)
      const visibleNames = assembled.tools.map(schema => schema.name)
      for (const bareTool of BARE_DELEGATION_TOOLS) {
        expect(visibleNames).not.toContain(bareTool)
      }
      if (mode === 'ptc') {
        expect(visibleNames).toEqual([RUN_CODE_NAME])
        const sdkText = assembled.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
        expect(sdkText).not.toContain('subagent:')
        expect(sdkText).not.toContain('subagent_fork:')
        expect(sdkText).not.toContain('list_subagent_models:')
        expect(sdkText).toContain('spawn_teammate:')
      } else {
        expect(visibleNames).toContain('spawn_teammate')
        expect(visibleNames).toContain('send_message')
        expect(visibleNames).toContain('list_agents')
      }
      expect(assembled.sections.some(section => section.name === 'tool:subagent' || section.name === 'tool:subagent_fork')).toBe(false)

      const spawned = await executeTool(ctx, lead, 'spawn_teammate', {
        name: 'worker-a',
        description: 'preset worker',
        prompt: 'Finish preset check',
      }, mode === 'ptc')
      expect(spawned.isError, resultText(spawned)).toBe(false)

      const rosterNames = ctx.agentTeams.listMembers(lead).map(member => member.name)
      expect(rosterNames).toEqual(['lead', 'worker-a'])
    },
  )

  it.each(['native', 'ptc'] as const)(
    'hides and blocks bare subagent* tools even when web-app preset mounted BEFORE agent-team (%s mode)',
    async (mode) => {
      const preset = mode === 'ptc' ? 'ptc' : 'standard'
      const { ctx } = await createBaseHost(mode)

      const presetScope = createScope(ctx, { preset })
      await mountPresetDelegation(presetScope.ctx, preset)

      const lead = await createLeadInScope(ctx, presetScope.ctx, `preset-before-team-${mode}`)

      // Before Team mounts, preset-scoped bare subagent controls ARE visible.
      const before = await assemblePrompt(ctx, lead)
      if (mode === 'native') {
        expect(before.tools.map(schema => schema.name)).toEqual(
          expect.arrayContaining(['subagent', 'subagent_fork', 'list_subagent_models', 'send_message', 'list_agents']),
        )
      } else {
        const sdkBefore = before.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
        expect(sdkBefore).toContain('subagent:')
        expect(sdkBefore).toContain('subagent_fork:')
      }

      // Now activate Agent Teams AFTER the preset already mounted.
      await ctx.plugin(TeamService)
      await ctx.plugin(toolTeam, { interrupt: false })

      const after = await assemblePrompt(ctx, lead)
      const afterNames = after.tools.map(schema => schema.name)
      for (const bareTool of BARE_DELEGATION_TOOLS) {
        expect(afterNames).not.toContain(bareTool)
      }
      expect(afterNames).not.toContain('interrupt_agent')
      expect(after.sections.some(section => section.name === 'tool:subagent' || section.name === 'tool:subagent_fork')).toBe(false)
      expect(after.contexts.some(entry => entry.name === 'tool:subagent:depth' || entry.name === 'tool:subagent_fork:depth')).toBe(false)

      if (mode === 'ptc') {
        expect(afterNames).toEqual([RUN_CODE_NAME])
        const sdkAfter = after.sections.find(section => section.name === 'tools:sdk')?.text ?? ''
        expect(sdkAfter).not.toContain('subagent:')
        expect(sdkAfter).not.toContain('subagent_fork:')
        expect(sdkAfter).not.toContain('list_subagent_models:')
        expect(sdkAfter).not.toContain('interrupt_agent:')
        expect(sdkAfter).toContain('spawn_teammate:')
        expect(sdkAfter).toContain('send_message:')
        expect(sdkAfter).toContain('list_agents:')
      } else {
        const sendSchema = after.tools.find(schema => schema.name === 'send_message')
        expect(JSON.stringify(sendSchema)).toContain('target')
        expect(JSON.stringify(sendSchema)).not.toContain('agent_id')
        const listSchema = after.tools.find(schema => schema.name === 'list_agents')
        expect(JSON.stringify(listSchema)).not.toContain('"scope"')
      }

      // Monotonic guard blocks direct/nested execution of all bare subagent* tools and legacy interrupt_agent.
      for (const blocked of [
        { name: 'subagent', args: { description: 'rogue', prompt: 'hi' }, pattern: /Agent Teams is active/u },
        { name: 'subagent_fork', args: { description: 'rogue', prompt: 'hi' }, pattern: /Agent Teams is active/u },
        { name: 'list_subagent_models', args: {}, pattern: /Agent Teams is active/u },
        { name: 'interrupt_agent', args: { agent_id: 'x' }, pattern: /unknown tool "interrupt_agent"|Agent Teams is active/u },
      ]) {
        const denied = await executeTool(ctx, lead, blocked.name, blocked.args, mode === 'ptc')
        expect(denied.isError).toBe(true)
        expect(resultText(denied)).toMatch(blocked.pattern)
      }

      // Team coordination creates durable teammates tracked in TeamRoster.
      const spawned = await executeTool(ctx, lead, 'spawn_teammate', {
        name: 'worker-b',
        description: 'late team worker',
        prompt: 'Report status',
      }, mode === 'ptc')
      expect(spawned.isError, resultText(spawned)).toBe(false)
      expect(ctx.agentTeams.listMembers(lead).map(member => member.name)).toEqual(['lead', 'worker-b'])

      // Non-Team ordinary subagent outside TeamRoster stays unblocked by Team's subagent guard.
      const ordinary = await ctx.subagents.startActivation({
        delivery: 'parent',
        provider: 'spawn',
        label: 'ordinary workflow child',
        request: {
          prompt: [{ type: 'text', text: 'check models' }],
          parent: lead,
        },
        signal: SIGNAL,
      })
      const externalAgent = ctx.agents.get(ordinary.childId)
      expect(externalAgent).toBeDefined()
      if (externalAgent === undefined) throw new Error('expected ordinary child agent')
      expect(ctx.agentTeams.tryMembership(externalAgent)).toBeUndefined()
      await externalAgent.ctx.plugin(ToolSubagent, { provider: 'spawn', toolName: 'subagent', maxDepth: 2 })
      const externalDelegation = await executeTool(ctx, externalAgent, 'subagent', {
        description: 'ordinary child delegation',
        prompt: 'finish nested work',
      }, mode === 'ptc')
      expect(externalDelegation.isError, resultText(externalDelegation)).toBe(false)
    },
  )

  it('blocks standalone subagent* and legacy control tools via agent-team guard even without tool-agent-team', async () => {
    const { ctx } = await createBaseHost('native')
    const presetScope = createScope(ctx, { preset: 'standard-guard-only' })
    await mountPresetDelegation(presetScope.ctx, 'standard')

    const lead = await createLeadInScope(ctx, presetScope.ctx, 'team-service-only-lead')
    await ctx.plugin(TeamService)

    for (const blocked of [
      { name: 'subagent', args: { description: 'rogue', prompt: 'hi' } },
      { name: 'subagent_fork', args: { description: 'rogue', prompt: 'hi' } },
      { name: 'list_subagent_models', args: {} },
      { name: 'send_message', args: { agent_id: 'x', message: 'hi' } },
      { name: 'interrupt_agent', args: { agent_id: 'x' } },
      { name: 'list_agents', args: { scope: 'children' } },
    ]) {
      const denied = await executeTool(ctx, lead, blocked.name, blocked.args)
      expect(denied.isError, `${blocked.name} must be denied by TeamService guard`).toBe(true)
      expect(resultText(denied)).toContain('Agent Teams is active')
    }
  })
})
