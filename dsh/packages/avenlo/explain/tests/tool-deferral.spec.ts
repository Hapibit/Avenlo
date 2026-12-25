/**
 * Dual-route deferred tool loading, local BM25 search, live activation, and HMR disposal tests
 * for `AvenloToolDeferralService` (`@deepseek-ai/dsh-avenlo-explain/tool-deferral`).
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, RUN_CODE_NAME, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { describe, expect, it } from 'vitest'
import { publicToolName, syncTools, type ToolBridgeOptions } from '../../../mcp/mcp-client/src/tools.ts'
import * as explainPlugin from '../src/index.ts'
import { inferCategoryFromToolName, isSkydiveTurnActiveOnContext } from '../src/tool-deferral-catalog.ts'
import { safeJsonStringify } from '../src/tool-deferral-search.ts'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  clearToolSearchIndexCache,
  DEFAULT_EAGER_AVENLO_TOOLS,
  DEFAULT_EAGER_INHERITED_TOOLS,
  DEFAULT_PREWARM_TTL_TURNS,
  DEFERRED_TOOL_CATEGORIES,
  getToolSearchIndexCacheStats,
  SHELL_FALLBACK_TOOLS,
  detectPlainLanguageToolPrewarm,
  measureToolDeferralSavings,
  searchDeferredTools,
  tokenizeToolSearchText,
} from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const simpleOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

describe('AvenloToolDeferralService', () => {
  it('tokenizes English identifiers, camelCase, snake_case, and Chinese bigrams cleanly', () => {
    const tokens = tokenizeToolSearchText('avenlo_graph_patch 画架构图')
    expect(tokens).toContain('avenlo')
    expect(tokens).toContain('graph')
    expect(tokens).toContain('patch')
    expect(tokens).toContain('架构')
    expect(tokens).toContain('构图')
  })

  it('ranks deferred tools by exact name, category, and bilingual keywords', () => {
    const entries = [
      {
        name: 'avenlo_graph_patch',
        category: 'graph',
        description: '增量修改架构图和流程图节点。',
        keywords: ['画图', '图工作台', 'canvas'],
        parametersSummary: '(path, expected_hash, ops)',
        activated: false,
      },
      {
        name: 'avenlo_pet_action',
        category: 'pet',
        description: '控制桌面宠物播放动作。',
        keywords: ['桌宠', '宠物', 'pet'],
        parametersSummary: '(pet_id?, name, appearance_revision)',
        activated: false,
      },
    ]
    const graphHits = searchDeferredTools(entries, '画图')
    expect(graphHits[0]?.name).toBe('avenlo_graph_patch')
    const petHits = searchDeferredTools(entries, '桌宠动作', { category: 'pet' })
    expect(petHits.map(hit => hit.name)).toEqual(['avenlo_pet_action'])
  })

  it('defers non-core tools on Turn 1 and dynamically activates them on avenlo_tools_search', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop.create(SessionId('deferral-root-1'), { provider: 'mock', model: 'mock' })
      const coreTool = defineTool({
        name: 'avenlo_memory_search',
        description: 'Core memory search tool.',
        parameters: { query: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      const deferredGraph = defineTool({
        name: 'avenlo_graph_patch',
        description: 'Patch a graph file incrementally.',
        parameters: { path: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      const deferredPet = defineTool({
        name: 'avenlo_pet_action',
        description: 'Trigger a desktop pet animation.',
        parameters: { name: { type: 'string', required: true } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })

      const deferral = ctx.get('avenloToolDeferral')
      expect(deferral).toBeDefined()
      const disposeCore = deferral!.registerAgentTool(agent, coreTool, { category: 'memory', eager: true })
      const disposeGraph = deferral!.registerAgentTool(agent, deferredGraph, { category: 'graph', keywords: ['画图', 'diagram'] })
      const disposePet = deferral!.registerAgentTool(agent, deferredPet, { category: 'pet', keywords: ['桌宠'] })

      // Turn 1: core + search tool are visible; deferred tools contribute 0 schema bytes.
      const turn1Names = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(turn1Names).toContain('avenlo_memory_search')
      expect(turn1Names).toContain(AVENLO_TOOLS_SEARCH_NAME)
      expect(turn1Names).not.toContain('avenlo_graph_patch')
      expect(turn1Names).not.toContain('avenlo_pet_action')

      // Search for graph tool -> promotes avenlo_graph_patch live into agent.ctx.tools.
      const res = await ctx.tools.execute({
        callId: ToolCallId('call-search-1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: '画图' },
        agent,
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
      const afterNames = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(afterNames).toContain('avenlo_graph_patch')
      expect(afterNames).not.toContain('avenlo_pet_action')

      // Promoted tool executes normally through the standard tool pipeline.
      const execGraph = await ctx.tools.execute({
        callId: ToolCallId('call-graph-1'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'a.graph.json' },
        agent,
        signal: new AbortController().signal,
      })
      expect(execGraph.isError).toBe(false)

      // Disposing removes both deferred and promoted tools cleanly.
      disposeGraph()
      disposePet()
      disposeCore()
      const finalNames = ctx.tools.schemas(agent).map(schema => schema.name)
      expect(finalNames).not.toContain('avenlo_graph_patch')
      expect(finalNames).not.toContain(AVENLO_TOOLS_SEARCH_NAME)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports accurate static schema byte and token savings', () => {
    const sampleDefs = [
      ...[...DEFAULT_EAGER_AVENLO_TOOLS].filter(name => name !== AVENLO_TOOLS_SEARCH_NAME).map(name => ({
        name,
        description: 'Core eager tool description',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      })),
      ...Array.from({ length: 24 }, (_, idx) => ({
        name: `avenlo_pet_tool_${String(idx)}`,
        description: 'Detailed domain-specific deferred tool description with parameter guidance and rules.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Identifier' },
            payload: { type: 'string', description: 'Structured command payload' },
          },
        },
      })),
    ]
    const report = measureToolDeferralSavings(sampleDefs)
    expect(report.totalTools).toBe(28)
    expect(report.eagerTools).toBe(4)
    expect(report.deferredTools).toBe(24)
    expect(report.savedPercent).toBeGreaterThan(80)
    expect(report.estimatedDeferredTurn1Tokens).toBeLessThan(report.estimatedFullTokens)
  })

  it('enforces strictEagerAllowlist over legacy eager:true while honoring eagerTools and strictEagerAllowlist:false', async () => {
    const ctx1 = new Context()
    await mountAgentLoopTestDependencies(ctx1, { systemPrompt: { includeHarnessIdentity: false } })
    ctx1.llm.registerAdapter(['mock'], new MockAdapter())
    const loop1 = await mountAgentLoopTestHarness(ctx1)
    await ctx1.plugin(AvenloToolDeferralService, { eagerTools: ['avenlo_kb_outline'] })

    try {
      const agent1 = await loop1.create(SessionId('strict-allowlist-1'), { provider: 'mock', model: 'mock' })
      const deferral1 = ctx1.get('avenloToolDeferral')!
      const makeTool = (name: string) => defineTool({
        name,
        description: `Tool ${name}`,
        parameters: { query: { type: 'string' } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_memory_search'), { category: 'memory', eager: true })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_memory_remember'), { category: 'memory', eager: true })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_memory_correct'), { category: 'memory', eager: true })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_memory_forget'), { category: 'memory', eager: true })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_kb_search'), { category: 'knowledge', eager: true })
      deferral1.registerAgentTool(agent1, makeTool('avenlo_kb_outline'), { category: 'knowledge', eager: true })

      const visible1 = ctx1.tools.schemas(agent1).map(s => s.name)
      expect(visible1).toContain('avenlo_memory_search')
      expect(visible1).toContain('avenlo_memory_remember')
      expect(visible1).toContain('avenlo_memory_correct')
      expect(visible1).toContain('avenlo_kb_outline')
      expect(visible1).not.toContain('avenlo_memory_forget')
      expect(visible1).not.toContain('avenlo_kb_search')

      // Legacy eager tools outside the default allowlist still receive rich default bilingual keywords when deferred.
      const resMem = await ctx1.tools.execute({
        callId: ToolCallId('call-forget-search'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: '忘记 删除记忆', category: 'memory' },
        agent: agent1,
        signal: new AbortController().signal,
      })
      expect(resMem.isError).toBe(false)
      expect(ctx1.tools.schemas(agent1).map(s => s.name)).toContain('avenlo_memory_forget')

      const res = await ctx1.tools.execute({
        callId: ToolCallId('call-kb-search'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: '文档搜索', category: 'knowledge' },
        agent: agent1,
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
      expect(ctx1.tools.schemas(agent1).map(s => s.name)).toContain('avenlo_kb_search')
    } finally {
      await ctx1.fiber.dispose()
    }

    const ctx2 = new Context()
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false } })
    ctx2.llm.registerAdapter(['mock'], new MockAdapter())
    const loop2 = await mountAgentLoopTestHarness(ctx2)
    await ctx2.plugin(AvenloToolDeferralService, { strictEagerAllowlist: false })
    try {
      const agent2 = await loop2.create(SessionId('legacy-allowlist-2'), { provider: 'mock', model: 'mock' })
      const deferral2 = ctx2.get('avenloToolDeferral')!
      deferral2.registerAgentTool(agent2, defineTool({
        name: 'avenlo_kb_search',
        description: 'Search KB',
        parameters: {},
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      }), { category: 'knowledge', eager: true })
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).toContain('avenlo_kb_search')
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('defers inherited preset/global tools on root agents, preserves run_code in PTC mode, and keeps subagents intact', async () => {
    class StubPtcRuntime extends PtcRuntime {
      readonly language = 'typescript'
      readonly isolation = 'stub'
      resolve(req: import('@deepseek-ai/dsh-ptc-runtime').PtcRunRequest) { return { ...req, cwd: process.cwd(), timeoutMs: 30_000 } }
      run(): Promise<import('@deepseek-ai/dsh-ptc-runtime').PtcRunResult> { return Promise.resolve({ logs: [] }) }
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false },
      tools: { mode: 'ptc' },
    })
    await ctx.plugin(StubPtcRuntime)
    ctx.llm.registerAdapter(['mock'], new MockAdapter())

    const globalTool = (name: string, description: string) => defineTool({
      name,
      description,
      parameters: { input: { type: 'string' } },
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    ctx.tools.register(globalTool('read', 'Read file'))
    ctx.tools.register(globalTool('schedule_create', 'Create scheduled reminder'))
    ctx.tools.register(globalTool('web_fetch', 'Fetch URL'))
    ctx.tools.register(globalTool('workflow', 'Run workflow'))
    ctx.tools.register(globalTool('present', 'Deliver file'))
    ctx.tools.register(globalTool('job_list', 'List jobs'))
    ctx.tools.register(globalTool('skill', 'Load skill'))
    ctx.tools.register(globalTool('get_goal', 'Get goal'))
    ctx.tools.register(globalTool('subagent_fork', 'Fork subagent'))
    ctx.tools.register(globalTool('working_directory', 'Read cwd'))

    const loop = await mountAgentLoopTestHarness(ctx)
    // Register an own-layer tool on a pre-existing root agent before mounting AvenloToolDeferralService.
    const existingRoot = await loop.create(SessionId('ptc-existing-root'), { provider: 'mock', model: 'mock' })
    existingRoot.ctx.tools.register(globalTool('custom_own_tool', 'Agent own tool'))

    await ctx.plugin(AvenloToolDeferralService)

    try {
      // run_code is never restricted; read & custom_own_tool stay eager; low-frequency inherited tools are deferred.
      const turn1Names = ctx.tools.schemas(existingRoot).map(s => s.name)
      expect(turn1Names).toContain(RUN_CODE_NAME)
      expect(turn1Names).toContain('read')
      expect(turn1Names).toContain('custom_own_tool')
      expect(turn1Names).toContain(AVENLO_TOOLS_SEARCH_NAME)
      expect(turn1Names).not.toContain('schedule_create')
      expect(turn1Names).not.toContain('web_fetch')
      expect(turn1Names).not.toContain('workflow')
      expect(turn1Names).not.toContain('present')
      expect(turn1Names).not.toContain('job_list')
      expect(turn1Names).not.toContain('skill')
      expect(turn1Names).not.toContain('get_goal')
      expect(turn1Names).not.toContain('subagent_fork')
      expect(turn1Names).not.toContain('working_directory')

      // Subagent keeps full inherited toolset without avenlo_tools_search.
      const childHandle = await ctx.agents.create({
        sessionId: SessionId('ptc-child-1'),
        parentAgent: existingRoot,
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { parentSession: existingRoot.session.id, origin: 'subagent' },
      })
      const childNames = ctx.tools.schemas(childHandle.agent).map(s => s.name)
      expect(childNames).toContain('schedule_create')
      expect(childNames).toContain('web_fetch')
      expect(childNames).not.toContain(AVENLO_TOOLS_SEARCH_NAME)
      await childHandle.dispose()

      // Promote schedule_create via avenlo_tools_search (invoked inside nested sub-dispatch or direct lookup).
      const service = ctx.get('avenloToolDeferral')
      expect(service).toBeInstanceOf(AvenloToolDeferralService)
      if (!(service instanceof AvenloToolDeferralService)) {
        throw new Error('expected AvenloToolDeferralService')
      }
      expect(service.listDeferredTools(existingRoot).some(t => t.name === 'schedule_create' && t.category === 'schedule')).toBe(true)

      // Test all 17 categories are valid in search tool schema and searchable.
      const searchSchema = ctx.tools.schemas(existingRoot).find(s => s.name === AVENLO_TOOLS_SEARCH_NAME)
      const props = (searchSchema?.parameters as { properties?: Record<string, { enum?: string[] }> })?.properties
      expect(props?.['category']?.enum).toEqual([...DEFERRED_TOOL_CATEGORIES])

      // Promote inherited tools monotonically until all inherited tools are active.
      for (const [query, category, expectedName] of [
        ['定时提醒', 'schedule', 'schedule_create'],
        ['抓取网页', 'web', 'web_fetch'],
        ['工作流', 'workflow', 'workflow'],
        ['交付成果', 'deliverables', 'present'],
        ['后台任务', 'jobs', 'job_list'],
        ['技能', 'skill', 'skill'],
        ['目标', 'goal', 'get_goal'],
        ['分叉', 'delegation', 'subagent_fork'],
        ['工作目录', 'general', 'working_directory'],
      ] as const) {
        const res = await ctx.tools.execute({
          callId: ToolCallId(`promote-${expectedName}`),
          name: AVENLO_TOOLS_SEARCH_NAME,
          arguments: { query, category },
          agent: existingRoot,
          signal: new AbortController().signal,
          parent: Symbol('ptc') as never,
        })
        expect(res.isError).toBe(false)
        expect(ctx.tools.schemas(existingRoot).map(s => s.name)).toContain(expectedName)
      }

      // Repeat search is monotonic and reports alreadyActive.
      const repeatRes = await ctx.tools.execute({
        callId: ToolCallId('repeat-schedule'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'schedule_create', category: 'schedule' },
        agent: existingRoot,
        signal: new AbortController().signal,
        parent: Symbol('ptc') as never,
      })
      expect(repeatRes.isError).toBe(false)
      const parsedRepeat = JSON.parse((repeatRes.content[0] as { text: string }).text) as { alreadyActive: string[] }
      expect(parsedRepeat.alreadyActive).toContain('schedule_create')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('respects DEFAULT_EAGER_INHERITED_TOOLS including run_code and honors deferInheritedTools: false', async () => {
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('read')).toBe(true)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('write')).toBe(true)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('edit')).toBe(true)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('glob')).toBe(true)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('grep')).toBe(true)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('pwsh')).toBe(false)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('bash')).toBe(false)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('todo_write')).toBe(false)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('ask_user_question')).toBe(false)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has('exit_plan_mode')).toBe(false)
    expect(DEFAULT_EAGER_INHERITED_TOOLS.has(RUN_CODE_NAME)).toBe(true)
    expect([...DEFAULT_EAGER_AVENLO_TOOLS]).toEqual([
      AVENLO_TOOLS_SEARCH_NAME,
      'avenlo_memory_search',
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_voice_hangup',
    ])

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    ctx.tools.register(defineTool({
      name: 'schedule_create',
      description: 'Create reminder',
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { deferInheritedTools: false })
    try {
      const agent = await loop.create(SessionId('no-inherit-defer'), { provider: 'mock', model: 'mock' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('schedule_create')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps rendered systemPrompt byte-identical when avenlo_tools_search promotes avenlo_explain_widget', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)
    await ctx.plugin(explainPlugin)

    try {
      const agent = await loop.create(SessionId('deferral-kv-invariance'), { provider: 'mock', model: 'mock' })
      const before = await ctx.systemPrompt.assemble({ scope: agent, agent })
      const beforePrompt = renderPrompt(before)
      expect(before.tools.some(tool => tool.name === explainPlugin.EXPLAIN_TOOL_NAME)).toBe(false)

      const searchRes = await ctx.tools.execute({
        callId: ToolCallId('call-promote-explain'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: '滑块 实验台', category: 'explain' },
        agent,
        signal: new AbortController().signal,
      })
      expect(searchRes.isError).toBe(false)

      const after = await ctx.systemPrompt.assemble({ scope: agent, agent })
      expect(after.tools.some(tool => tool.name === explainPlugin.EXPLAIN_TOOL_NAME)).toBe(true)
      expect(renderPrompt(after)).toBe(beforePrompt)
      const explainSchema = after.tools.find(tool => tool.name === explainPlugin.EXPLAIN_TOOL_NAME)
      expect(explainSchema?.description).toContain('--avenlo-explain-{fg,bg,surface,muted,border,primary,primary-fg}')
      expect(explainSchema?.description).toContain('window.avenloExplain')
      expect(explainSchema?.description).toContain('禁止强行插入测验')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps shipped Web bundle presets harmonized, contradiction-free, and minimal strictly leaner than standard', async () => {
    const readBundle = (rel: string): Promise<string> =>
      readFile(fileURLToPath(new URL(`../../../bundle/web-app/${rel}`, import.meta.url)), 'utf8')
    const [base, standard, superAgent, ptc, minimal, cordis] = await Promise.all([
      readBundle('cordis.patch.yml'),
      readBundle('presets/standard.patch.yml'),
      readBundle('presets/super-agent.patch.yml'),
      readBundle('presets/ptc.patch.yml'),
      readBundle('presets/minimal.patch.yml'),
      readBundle('presets/cordis.patch.yml'),
    ])

    const extractPrefix = (yaml: string): string => {
      const match = /(?:personaPrefix|prefix): \|\n([\s\S]*?)(?:\n {0,14}(?:- id:|complete:|# Full-text))/u.exec(yaml)
      if (!match?.[1]) throw new Error('failed to extract persona prefix from bundle patch')
      return match[1]
    }

    const standardPrefix = extractPrefix(standard)
    const minimalPrefix = extractPrefix(minimal)
    const ptcPrefix = extractPrefix(ptc)
    const superAgentPrefix = extractPrefix(superAgent)

    // Minimal must be strictly and substantially leaner than standard, with zero Mermaid contradiction.
    expect(minimalPrefix.length).toBeLessThan(standardPrefix.length * 0.6)
    expect(minimalPrefix).not.toContain('Use Mermaid for a static diagram')
    expect(minimalPrefix).toContain('never fall back to raw Mermaid/SVG')

    // Shipped web-app disables tool deferral so mounted tools are directly available on Turn 1.
    expect(base).toMatch(/id:\s*avenlo-tool-deferral[\s\S]{0,120}enabled:\s*false/u)

    // PTC must route all Avenlo tools through run_code + tools.* SDK, never direct tool calls.
    expect(ptcPrefix).toContain('tools.avenlo_explain_widget')
    expect(ptcPrefix).toContain('tools.avenlo_kb_outline')
    expect(ptcPrefix).toContain('tools.avenlo_kb_read')
    expect(ptcPrefix).toContain('never invoke SDK-declared tools directly outside `run_code`')

    // Super-agent calls avenlo_readonly_ptc directly when mounted (never via avenlo_tools_search).
    expect(superAgentPrefix).toContain('call `avenlo_readonly_ptc` directly when mounted')

    // All 6 Web bundle prompt layers expose direct Turn-1 tools without stale avenlo_tools_search instructions.
    for (const content of [extractPrefix(base), standardPrefix, superAgentPrefix, ptcPrefix, minimalPrefix, extractPrefix(cordis)]) {
      expect(content).not.toContain('avenlo_tools_search')
      expect(content).toContain('directly available on Turn 1')
      expect(content).toContain('never fall back to raw Mermaid/SVG')
    }
  })

  it('auto-promotes /plan and /goal required tools on mode activation while keeping normal Turn 1 deferred', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())

    const makeInherited = (name: string) => defineTool({
      name,
      description: `Tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    for (const name of [
      'read',
      'exit_plan_mode',
      'ask_user_question',
      'get_goal',
      'create_goal',
      'update_goal',
      'todo_write',
      'web_search',
    ]) {
      ctx.tools.register(makeInherited(name))
    }

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop.create(SessionId('mode-aware-deferral'), { provider: 'mock', model: 'mock' })
      // Fresh normal Turn 1 keeps plan/goal tools deferred.
      const turn1 = ctx.tools.schemas(agent).map(s => s.name)
      expect(turn1).toContain('read')
      expect(turn1).toContain(AVENLO_TOOLS_SEARCH_NAME)
      expect(turn1).not.toContain('exit_plan_mode')
      expect(turn1).not.toContain('ask_user_question')
      expect(turn1).not.toContain('get_goal')
      expect(turn1).not.toContain('todo_write')
      expect(turn1).not.toContain('web_search')

      // Entering /plan automatically promotes exit_plan_mode & ask_user_question without avenlo_tools_search.
      agent.session.append('command/run', {
        commandId: 'cmd-plan-1' as never,
        name: 'plan',
        args: '',
        source: { kind: 'user' },
      })
      const afterPlan = ctx.tools.schemas(agent).map(s => s.name)
      expect(afterPlan).toContain('exit_plan_mode')
      expect(afterPlan).toContain('ask_user_question')
      expect(afterPlan).not.toContain('get_goal')
      expect(afterPlan).not.toContain('web_search')

      // Entering /goal <objective> automatically promotes goal + todo_write tools while keeping web_search deferred.
      agent.session.append('command/run', {
        commandId: 'cmd-goal-1' as never,
        name: 'goal',
        args: 'Finish full migration cleanly',
        source: { kind: 'user' },
      })
      const afterGoal = ctx.tools.schemas(agent).map(s => s.name)
      expect(afterGoal).toContain('get_goal')
      expect(afterGoal).toContain('create_goal')
      expect(afterGoal).toContain('update_goal')
      expect(afterGoal).toContain('todo_write')
      expect(afterGoal).not.toContain('web_search')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps pwsh/bash capability-adaptive eager when read or edit is missing and reconciles tools/change transitions', async () => {
    expect([...SHELL_FALLBACK_TOOLS]).toEqual(['pwsh', 'bash'])

    const makeTool = (name: string, description = `Tool ${name}`) => defineTool({
      name,
      description,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    // 1. Agent with pwsh/bash + schedule_create but neither read nor edit: shells stay eager on Turn 1.
    const ctx1 = new Context()
    await mountAgentLoopTestDependencies(ctx1, { systemPrompt: { includeHarnessIdentity: false } })
    ctx1.llm.registerAdapter(['mock'], new MockAdapter())
    const disposeRead1 = ctx1.tools.register(makeTool('read'))
    const disposeEdit1 = ctx1.tools.register(makeTool('edit'))
    ctx1.tools.register(makeTool('pwsh'))
    ctx1.tools.register(makeTool('bash'))
    let disposeSchedule1 = ctx1.tools.register(makeTool('schedule_create'))
    let disposeWebFetch1 = ctx1.tools.register(makeTool('web_fetch'))
    const loop1 = await mountAgentLoopTestHarness(ctx1)
    await ctx1.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop1.create(SessionId('adaptive-shell-root'), { provider: 'mock', model: 'mock' })
      const deferral = ctx1.get('avenloToolDeferral')
      if (!(deferral instanceof AvenloToolDeferralService)) {
        throw new Error('expected AvenloToolDeferralService')
      }
      deferral.registerAgentTool(agent, makeTool('avenlo_graph_patch'), { category: 'graph' })
      // Own-layer tool enters nonRestrictableNames, then gets removed on dispose.
      const disposeOwn = agent.ctx.tools.register(makeTool('own_ephemeral_tool'))
      ctx1.emit('tools/change')

      const standardNames = ctx1.tools.schemas(agent).map(s => s.name)
      expect(standardNames).toContain('read')
      expect(standardNames).toContain('edit')
      expect(standardNames).not.toContain('pwsh')
      expect(standardNames).not.toContain('bash')
      expect(standardNames).not.toContain('schedule_create')
      expect(standardNames).not.toContain('web_fetch')

      // Transition standard -> minimal: remove read, edit, schedule_create, web_fetch, and own tool.
      disposeOwn()
      disposeRead1()
      disposeEdit1()
      disposeSchedule1()
      disposeWebFetch1()

      const minimalNames = ctx1.tools.schemas(agent).map(s => s.name)
      expect(minimalNames).toContain('pwsh')
      expect(minimalNames).toContain('bash')
      expect(minimalNames).toContain(AVENLO_TOOLS_SEARCH_NAME)
      const minimalDeferred = deferral.listDeferredTools(agent).map(t => t.name)
      expect(minimalDeferred).toEqual(['avenlo_graph_patch'])

      // Re-register read, edit, schedule_create, and web_fetch (minimal -> standard):
      // pwsh/bash and schedule_create/web_fetch must all re-defer cleanly without nonRestrictable poisoning.
      ctx1.tools.register(makeTool('read'))
      ctx1.tools.register(makeTool('edit'))
      disposeSchedule1 = ctx1.tools.register(makeTool('schedule_create', 'Updated reminder'))
      disposeWebFetch1 = ctx1.tools.register(makeTool('web_fetch'))

      const restoredNames = ctx1.tools.schemas(agent).map(s => s.name)
      expect(restoredNames).toContain('read')
      expect(restoredNames).toContain('edit')
      expect(restoredNames).not.toContain('pwsh')
      expect(restoredNames).not.toContain('bash')
      expect(restoredNames).not.toContain('schedule_create')
      expect(restoredNames).not.toContain('web_fetch')

      // Updating an inherited tool definition refreshes its deferred metadata cleanly.
      disposeSchedule1()
      ctx1.tools.register(makeTool('schedule_create', 'Re-updated reminder'))
      const refreshedSchedule = deferral.listDeferredTools(agent).find(t => t.name === 'schedule_create')
      expect(refreshedSchedule?.description).toBe('Re-updated reminder')

      // Activate pwsh via avenlo_tools_search, then switch standard -> minimal -> standard:
      // pwsh stays visible via searchActivatedNames while bash re-defers.
      const searchPwsh = await ctx1.tools.execute({
        callId: ToolCallId('search-pwsh-1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'pwsh', category: 'general' },
        agent,
        signal: new AbortController().signal,
      })
      expect(searchPwsh.isError).toBe(false)
      expect(ctx1.tools.schemas(agent).map(s => s.name)).toContain('pwsh')
    } finally {
      await ctx1.fiber.dispose()
    }

    // 2. Partial capability (only read, no edit) keeps pwsh eager; registering edit later defers pwsh.
    // Also test searchActivatedNames persistence across standard -> minimal -> standard.
    const ctx2 = new Context()
    await mountAgentLoopTestDependencies(ctx2, { systemPrompt: { includeHarnessIdentity: false } })
    ctx2.llm.registerAdapter(['mock'], new MockAdapter())
    ctx2.tools.register(makeTool('read'))
    ctx2.tools.register(makeTool('pwsh'))
    ctx2.tools.register(makeTool('bash'))
    const loop2 = await mountAgentLoopTestHarness(ctx2)
    await ctx2.plugin(AvenloToolDeferralService)

    try {
      const agent2 = await loop2.create(SessionId('partial-capability-root'), { provider: 'mock', model: 'mock' })
      const deferral2 = ctx2.get('avenloToolDeferral')
      if (!(deferral2 instanceof AvenloToolDeferralService)) {
        throw new Error('expected AvenloToolDeferralService')
      }
      // Only read exists, no deferred tools -> pwsh & bash stay eager and search tool is not mounted.
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).toEqual(expect.arrayContaining(['read', 'pwsh', 'bash']))
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).not.toContain(AVENLO_TOOLS_SEARCH_NAME)

      // Register edit eagerly on agent -> triggers adaptive deferral of pwsh & bash.
      const disposeEdit2 = deferral2.registerAgentTool(agent2, makeTool('edit'), { eager: true })
      expect(deferral2.listDeferredTools(agent2).map(t => t.name)).toContain('edit')
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).not.toContain('pwsh')
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).not.toContain('bash')
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).toContain(AVENLO_TOOLS_SEARCH_NAME)

      // Activate pwsh via search, then remove edit -> pwsh & bash visible and search tool unmounts (0 deferred).
      await ctx2.tools.execute({
        callId: ToolCallId('search-pwsh-2'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'pwsh', category: 'general' },
        agent: agent2,
        signal: new AbortController().signal,
      })
      disposeEdit2()
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).toContain('pwsh')
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).toContain('bash')
      expect(ctx2.tools.schemas(agent2).map(s => s.name)).not.toContain(AVENLO_TOOLS_SEARCH_NAME)

      // Re-register edit eagerly via ctx2.tools -> bash re-defers, pwsh stays visible via searchActivatedNames!
      ctx2.tools.register(makeTool('edit'))
      const finalNames2 = ctx2.tools.schemas(agent2).map(s => s.name)
      expect(finalNames2).toContain('pwsh')
      expect(finalNames2).not.toContain('bash')

      // Also exercise eager registerAgentTool with strictEagerAllowlist:false for 'read' / 'edit'.
      const ctx3 = new Context()
      await mountAgentLoopTestDependencies(ctx3, { systemPrompt: { includeHarnessIdentity: false } })
      ctx3.llm.registerAdapter(['mock'], new MockAdapter())
      ctx3.tools.register(makeTool('read'))
      ctx3.tools.register(makeTool('pwsh'))
      const loop3 = await mountAgentLoopTestHarness(ctx3)
      await ctx3.plugin(AvenloToolDeferralService, { strictEagerAllowlist: false })
      try {
        const agent3 = await loop3.create(SessionId('eager-reg-capability'), { provider: 'mock', model: 'mock' })
        const deferral3 = ctx3.get('avenloToolDeferral')!
        const dEdit3 = deferral3.registerAgentTool(agent3, makeTool('edit'), { eager: true })
        expect(ctx3.tools.schemas(agent3).map(s => s.name)).toContain('edit')
        expect(ctx3.tools.schemas(agent3).map(s => s.name)).not.toContain('pwsh')
        dEdit3()
      } finally {
        await ctx3.fiber.dispose()
      }
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('covers BM25 search edge cases, parameter summarization, category inference, mode projections, and service guards', async () => {
    // Search edge cases: empty category, empty query tokens, exact & substring boost, tie-break, limit, 0-score
    expect(searchDeferredTools([], 'anything')).toEqual([])
    const tieEntries = [
      { name: 'tool_b', category: 'general', description: 'alpha helper', keywords: [], parametersSummary: '()', activated: false },
      { name: 'tool_a', category: 'general', description: 'alpha helper', keywords: [], parametersSummary: '()', activated: false },
      { name: 'exact_name', category: 'general', description: 'desc', keywords: [], parametersSummary: '()', activated: false },
      { name: 'sub_exact_name_extra', category: 'general', description: 'desc', keywords: [], parametersSummary: '()', activated: false },
    ]
    expect(searchDeferredTools(tieEntries, '???', { limit: 2 }).map(h => h.name)).toEqual(['tool_b', 'tool_a'])
    expect(searchDeferredTools(tieEntries, 'alpha').map(h => h.name)).toEqual(['tool_a', 'tool_b'])
    expect(searchDeferredTools(tieEntries, 'exact_name').map(h => h.name)).toEqual(['exact_name', 'sub_exact_name_extra'])
    expect(searchDeferredTools(tieEntries, 'nonexistent_token')).toEqual([])

    // Savings edge cases: empty defs, search tool already present, includeDefaultInheritedEager: false
    expect(measureToolDeferralSavings([]).savedPercent).toBe(0)
    const searchAlreadyPresent = measureToolDeferralSavings([
      { name: AVENLO_TOOLS_SEARCH_NAME, description: 'search', parameters: {} },
      { name: 'other_tool', description: 'other', parameters: {} },
    ], { includeDefaultInheritedEager: false, eagerTools: ['other_tool'] })
    expect(searchAlreadyPresent.deferredTools).toBe(0)
    expect(searchAlreadyPresent.eagerTools).toBe(2)

    // Service with enabled: false skips deferral/prefetch overhead while keeping diagnostics & telemetry active
    const ctxDisabled = new Context()
    await mountAgentLoopTestDependencies(ctxDisabled, { systemPrompt: { includeHarnessIdentity: false } })
    let resolveModelCallsWhenDisabled = 0
    ctxDisabled.llm.registerAdapter(['mock'], new class extends MockAdapter {
      override async resolveModel(model: string): Promise<LlmResolvedModelInfo> {
        resolveModelCallsWhenDisabled += 1
        return { id: model, provider: 'mock', name: model }
      }
    }())
    const loopDisabled = await mountAgentLoopTestHarness(ctxDisabled)
    await ctxDisabled.plugin(AvenloToolDeferralService, { enabled: false })
    try {
      const rootDisabled = await loopDisabled.create(SessionId('disabled-root'), { provider: 'mock', model: 'mock' })
      const deferralDisabled = ctxDisabled.get('avenloToolDeferral')
      if (!(deferralDisabled instanceof AvenloToolDeferralService)) {
        throw new Error('expected AvenloToolDeferralService')
      }
      expect(deferralDisabled.listDeferredTools(rootDisabled)).toEqual([])
      const makeRawTool = (name: string) => defineTool({
        name,
        description: name,
        parameters: { target_path: { type: 'string', required: true, description: 'Target path' } },
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      deferralDisabled.registerAgentTool(rootDisabled, makeRawTool('avenlo_graph_patch'))
      expect(ctxDisabled.tools.schemas(rootDisabled).map(s => s.name)).toContain('avenlo_graph_patch')
      expect(ctxDisabled.tools.schemas(rootDisabled).map(s => s.name)).not.toContain(AVENLO_TOOLS_SEARCH_NAME)
      rootDisabled.session.append('plan/mode', { active: true })
      ctxDisabled.emit('tools/change')
      ctxDisabled.emit('llm/adapters-updated')
      await ctxDisabled.systemPrompt.assemble({ scope: rootDisabled, agent: rootDisabled, readonly: false })
      expect(resolveModelCallsWhenDisabled).toBe(0)

      // Diagnostics (`enrichInvalidToolArgsFailure`) & telemetry (`reliabilityTracker`) remain active when enabled: false.
      const invalidRes = await ctxDisabled.tools.execute({
        name: 'avenlo_graph_patch',
        callId: ToolCallId('disabled-invalid-args'),
        arguments: { targetPath: 'wrong-camel-case' },
        agent: rootDisabled,
        signal: new AbortController().signal,
      })
      expect(invalidRes.isError).toBe(true)
      expect(JSON.stringify(invalidRes.content)).toContain('target_path')
      expect(deferralDisabled.getToolCallStats(rootDisabled).failedCalls).toBe(1)
    } finally {
      await ctxDisabled.fiber.dispose()
    }

    // Service with deferInheritedTools:false + plan/mode before any registerAgentTool (state === undefined in promoteDeferredTools)
    const ctxNoDefer = new Context()
    await mountAgentLoopTestDependencies(ctxNoDefer, { systemPrompt: { includeHarnessIdentity: false } })
    ctxNoDefer.llm.registerAdapter(['mock'], new MockAdapter())
    const loopNoDefer = await mountAgentLoopTestHarness(ctxNoDefer)
    await ctxNoDefer.plugin(AvenloToolDeferralService, { deferInheritedTools: false })
    try {
      const noDeferRoot = await loopNoDefer.create(SessionId('no-defer-plan-root'), { provider: 'mock', model: 'mock' })
      noDeferRoot.session.append('plan/mode', { active: true })
    } finally {
      await ctxNoDefer.fiber.dispose()
    }

    // Exercise readSessionProjectionState when sessionProjections is absent on ctx
    const ctxNoProj = new Context()
    const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    const { ToolRuntime } = await import('@deepseek-ai/dsh-tools')
    await ctxNoProj.plugin(SystemPrompt)
    await ctxNoProj.plugin(ToolRuntime)
    const fakeSession = { id: SessionId('no-proj-s'), header: { origin: 'user' } } as never
    const fakeAgent = { id: 'no-proj-a', ctx: ctxNoProj, session: fakeSession } as never
    ctxNoProj.provide('agents', { roots: () => [fakeAgent], get: () => fakeAgent } as never)
    await ctxNoProj.plugin(AvenloToolDeferralService, { deferInheritedTools: false })
    await ctxNoProj.systemPrompt.assemble({ scope: ctxNoProj, agent: fakeAgent, readonly: false })
    await ctxNoProj.fiber.dispose()

    // Full coverage for category inference, parameter summarization, mode projections, re-registration, and search guards
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const projectionStates = new Map<string, unknown>()
    const originalProjections = ctx.get('sessionProjections')
    if (originalProjections === undefined) {
      ctx.provide('sessionProjections', {
        stateOf: (_session: unknown, key: string) => projectionStates.get(key),
      } as never)
    } else {
      const origStateOf: (session: unknown, key: string) => unknown = originalProjections.stateOf.bind(originalProjections) as never
      originalProjections.stateOf = ((session: unknown, key: string): unknown => {
        if (projectionStates.has(key)) return projectionStates.get(key)
        return origStateOf(session, key)
      }) as typeof originalProjections.stateOf
    }
    let rootPlanRestricted = false
    ctx.provide('planMode', { isRestricted: () => rootPlanRestricted } as never)

    const makeInherited = (name: string) => defineTool({
      name,
      description: `Coverage tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    for (const name of [
      'read',
      'edit',
      'avenlo_kb_custom',
      'avenlo_observe_custom',
      'avenlo_recent_custom',
      'avenlo_readonly_custom',
      'avenlo_practice_custom',
      'schedule_custom',
      'custom_goal',
      'workflow',
      'subagent_custom',
      'send_message',
      'interrupt_agent',
      'list_agents',
      'web_custom',
      'job_custom',
      'skill',
      'present',
      'exit_plan_mode',
      'ask_user_question',
      'get_goal',
      'create_goal',
      'update_goal',
      'todo_write',
    ]) {
      ctx.tools.register(makeInherited(name))
    }

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { eagerTools: ['own_eager_custom'] })

    try {
      const root = await loop.create(SessionId('coverage-root'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!
      if (!(deferral instanceof AvenloToolDeferralService)) throw new Error('expected AvenloToolDeferralService')

      // Exercise summarizeToolParameters: non-record parameters, raw properties, >12 props, required array, non-record prop
      const richParamsTool: ToolDefinition = {
        ...makeInherited('avenlo_custom_rich'),
        description: 'Rich params tool',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['p1'],
          properties: {
            p1: { type: 'string' },
            p2: {},
            p3: 'primitive-prop',
            p4: { type: 'number' },
            p5: { type: 'boolean' },
            p6: { type: 'string' },
            p7: { type: 'string' },
            p8: { type: 'string' },
            p9: { type: 'string' },
            p10: { type: 'string' },
            p11: { type: 'string' },
            p12: { type: 'string' },
            p13: { type: 'string' },
          },
        },
      }
      const flatParamsTool: ToolDefinition = {
        ...makeInherited('avenlo_custom_flat'),
        description: 'Flat params tool without properties wrapper',
        parameters: {
          type: 'object',
          additionalProperties: false,
          flag: { type: 'boolean' },
        },
      }
      const nonObjectParamsTool: ToolDefinition = {
        ...makeInherited('avenlo_custom_primitive'),
        description: 'No object params',
        parameters: 'invalid' as never,
      }

      const dCoreMem = deferral.registerAgentTool(root, makeInherited('avenlo_memory_search'), { eager: true })
      const dOwnEager = deferral.registerAgentTool(root, makeInherited('own_eager_custom'), { eager: true })
      const dValid1 = deferral.registerAgentTool(root, makeInherited('avenlo_custom_valid'), { category: 'general' })
      const dRich1 = deferral.registerAgentTool(root, richParamsTool, { keywords: ['customkw'] })
      const dFlat = deferral.registerAgentTool(root, flatParamsTool)
      // Promote valid tool, emit tools/change while own-registered promoted tool exists,
      // then re-register to cover previous.activeDisposer cleanup.
      const promoteValid = await ctx.tools.execute({
        callId: ToolCallId('promote-valid'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'avenlo_custom_valid' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(promoteValid.isError).toBe(false)
      ctx.emit('tools/change')
      const dValid2 = deferral.registerAgentTool(root, makeInherited('avenlo_custom_valid'), { category: 'general' })
      const dNonObj = deferral.registerAgentTool(root, nonObjectParamsTool)
      const dBuiltinMerge = deferral.registerAgentTool(root, makeInherited('avenlo_kb_read'), { keywords: ['extra_kw'] })
      dValid1() // stale disposer no-op since replaced by dValid2
      dValid2()
      dValid2() // idempotent second call
      dFlat()
      dRich1()
      dNonObj()
      dBuiltinMerge()
      dOwnEager()
      dCoreMem()

      // Search with no hits & default limit / undefined category
      const noHitsRes = await ctx.tools.execute({
        callId: ToolCallId('no-hits'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'xyznomatch' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(noHitsRes.isError).toBe(false)
      expect((noHitsRes.content[0] as { text: string }).text).toContain('availableCategories')

      // Check isConcurrencySafe on search tool
      expect(ctx.tools.executionMode({
        callId: ToolCallId('exec-mode-1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'x' },
        agent: root,
        signal: new AbortController().signal,
      })).toEqual({ kind: 'parallel' })

      // Exercise mode projections & session/event branches:
      // 1. Non-object event data, non-string command args/action/phase, plan off, goal clear/pause
      root.session.append('plan/mode', 'invalid-payload' as never)
      root.session.append('command/run', { commandId: 'c1' as never, name: 'plan', args: 'off', source: { kind: 'user' } })
      root.session.append('command/run', { commandId: 'c1b' as never, name: 'plan', args: 123, source: { kind: 'user' } } as never)
      root.session.append('command/run', { commandId: 'c2' as never, name: 'goal', args: 'clear', source: { kind: 'user' } })
      root.session.append('command/run', { commandId: 'c2b' as never, name: 'goal', args: 123, source: { kind: 'user' } } as never)
      root.session.append('goal/change', { action: 'clear', phase: 'active' } as never)
      root.session.append('goal/change', { action: 123, phase: 456 } as never)
      // 2. Plan & goal projections across agentPresets, agent.ctx.planMode, ctx.planMode, and sessionProjections
      let presetPlanRestricted = false
      projectionStates.set('plan', { active: true })
      projectionStates.set('goal', { current: { phase: 'complete' } })
      root.ctx.provide('agentPresets', {
        serviceFor: () => ({ isRestricted: () => presetPlanRestricted }),
      } as never)
      rootPlanRestricted = true
      await ctx.systemPrompt.assemble({ scope: root, agent: root, readonly: false })

      projectionStates.set('plan', { wanted: true })
      projectionStates.set('goal', { current: 'bad' })
      rootPlanRestricted = false
      await ctx.systemPrompt.assemble({ scope: root, agent: root, readonly: false })

      // Cover sessionProjections plan/goal fallback checks directly
      const ctxProj = new Context()
      await mountAgentLoopTestDependencies(ctxProj, { systemPrompt: { includeHarnessIdentity: false } })
      ctxProj.llm.registerAdapter(['mock'], new MockAdapter())
      const projMap = new Map<string, unknown>()
      const realProj = ctxProj.get('sessionProjections')
      if (realProj === undefined) throw new Error('expected sessionProjections')
      realProj.stateOf = ((_session: unknown, key: string) => projMap.get(key)) as typeof realProj.stateOf
      const loopProj = await mountAgentLoopTestHarness(ctxProj)
      await ctxProj.plugin(AvenloToolDeferralService)
      try {
        const pRoot = await loopProj.create(SessionId('proj-root'), { provider: 'mock', model: 'mock' })
        // Pre-assemble before any deferred tools exist (state === undefined -> promoteDeferredTools early return)
        projMap.set('plan', { ownActive: true })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        projMap.set('plan', { ownWanted: true })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        projMap.set('plan', { active: true })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        projMap.set('plan', { wanted: true })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        projMap.set('plan', { running: { wanted: true } })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        projMap.set('plan', {})
        projMap.set('goal', { current: { phase: 'active' } })
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
        // Missing stateOf on sessionProjections
        realProj.stateOf = undefined as never
        await ctxProj.systemPrompt.assemble({ scope: pRoot, agent: pRoot, readonly: false })
      } finally {
        await ctxProj.fiber.dispose()
      }

      // Also cover readonly: true & agentPresets.serviceFor returning true
      projectionStates.set('plan', { running: { wanted: true } })
      projectionStates.set('goal', { current: { phase: 'active' } })
      presetPlanRestricted = true
      await ctx.systemPrompt.assemble({ scope: root, agent: root, readonly: true })
      // Trigger tools/change while plan/goal projections are active to exercise nested withReconcilingGuard
      ctx.emit('tools/change')
      expect(ctx.tools.schemas(root).map(s => s.name)).toContain('exit_plan_mode')
      expect(ctx.tools.schemas(root).map(s => s.name)).toContain('todo_write')

      // 3. plan/mode active:true & goal/change active events
      projectionStates.clear()
      root.session.append('plan/mode', { active: true })
      root.session.append('goal/change', { action: 'update', phase: 'active' } as never)

      // 4. Child agent cannot execute avenlo_tools_search directly (live root agent required guard)
      const child = await ctx.agents.create({
        sessionId: SessionId('guard-child'),
        parentAgent: root,
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { parentSession: root.session.id, origin: 'subagent' },
      })
      // Subagent event should be ignored by findRootAgentBySession
      child.agent.session.append('plan/mode', { active: true })
      // Registering on subagent executes eager fallback path
      const dChild = deferral.registerAgentTool(child.agent, makeInherited('child_only_tool'))
      dChild()
      const searchToolDef = ctx.tools.get(AVENLO_TOOLS_SEARCH_NAME, root)!
      await expect(searchToolDef.execute({ query: 'x' }, {
        agent: child.agent,
        signal: new AbortController().signal,
      } as never)).rejects.toThrow('live root agent required')
      await child.dispose()
    } finally {
      await ctx.fiber.dispose()
    }

    // Exercise applyDenyRestriction when ALL target tools are non-restrictable (disposer === undefined)
    const ctxOwnOnly = new Context()
    await mountAgentLoopTestDependencies(ctxOwnOnly, { systemPrompt: { includeHarnessIdentity: false } })
    ctxOwnOnly.llm.registerAdapter(['mock'], new MockAdapter())
    const loopOwnOnly = await mountAgentLoopTestHarness(ctxOwnOnly)
    await ctxOwnOnly.plugin(AvenloToolDeferralService)
    try {
      const ownRoot = await loopOwnOnly.create(SessionId('own-only-root'), { provider: 'mock', model: 'mock' })
      ownRoot.ctx.tools.register(makeInherited('own_only_non_restrictable'))
      ctxOwnOnly.emit('tools/change')
      expect(ctxOwnOnly.tools.schemas(ownRoot).map(s => s.name)).toContain('own_only_non_restrictable')
    } finally {
      await ctxOwnOnly.fiber.dispose()
    }

    // Exercise direct service construction (default config parameter) & missing optional sessionProjections
    const ctxDirect = new Context()
    await mountAgentLoopTestDependencies(ctxDirect, { systemPrompt: { includeHarnessIdentity: false } })
    ctxDirect.llm.registerAdapter(['mock'], new MockAdapter())
    const loopDirect = await mountAgentLoopTestHarness(ctxDirect)
    const directRoot = await loopDirect.create(SessionId('direct-ctor-root'), { provider: 'mock', model: 'mock' })
    const directDeferral = new AvenloToolDeferralService(ctxDirect)
    expect(directDeferral).toBeInstanceOf(AvenloToolDeferralService)
    await ctxDirect.systemPrompt.assemble({ scope: directRoot, agent: directRoot, readonly: false })
    await ctxDirect.fiber.dispose()
  })

  it('pre-warms deferred tools on plain-language user intent without bloating ordinary chat or coding Turn 1', async () => {
    // Ordinary greetings, short chat, and normal code edits trigger zero pre-warming.
    expect(detectPlainLanguageToolPrewarm('')).toEqual([])
    expect(detectPlainLanguageToolPrewarm('你好呀，今天有点累')).toEqual([])
    expect(detectPlainLanguageToolPrewarm('帮我修改 src/utils.ts 里的 clamp 函数')).toEqual([])

    // High-precision everyday intents pre-warm exact domain tools.
    expect(detectPlainLanguageToolPrewarm('帮我画个架构图理清一下模块关系')).toEqual([
      'avenlo_graph_read',
      'avenlo_graph_write',
      'avenlo_graph_patch',
    ])
    expect(detectPlainLanguageToolPrewarm('这段太抽象了，做个交互式演示给我看')).toEqual(['avenlo_explain_widget'])
    expect(detectPlainLanguageToolPrewarm('帮我核验一下这份合同里有没有风险条款')).toEqual([
      'avenlo_kb_outline',
      'avenlo_kb_search',
      'avenlo_kb_read',
    ])
    expect(detectPlainLanguageToolPrewarm('帮我联网查一下最新版本发布说明')).toEqual(['web_search', 'web_fetch'])
    expect(detectPlainLanguageToolPrewarm('帮我记住我喜欢简洁中文回复')).toEqual([
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_memory_forget',
      'avenlo_memory_index',
    ])
    expect(detectPlainLanguageToolPrewarm('帮我修改记忆，把旧偏好删掉记忆')).toEqual([
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_memory_forget',
      'avenlo_memory_index',
    ])
    expect(detectPlainLanguageToolPrewarm('每天晚上九点提醒我复习高数')).toEqual([
      'schedule_create',
      'schedule_list',
    ])
    expect(detectPlainLanguageToolPrewarm('帮我加一条待办：明天提交周报')).toEqual([
      'avenlo_companion_todo',
    ])
    // Software/UI task mentions of "todo list" must NOT falsely activate personal todo tool.
    expect(detectPlainLanguageToolPrewarm('帮我用 React 实现一个 todo list 组件')).toEqual([])

    // C1: isSkydiveTurnActiveOnContext works safely with a native Set (preserving `this` binding).
    const nativeTurns = new Set<string>(['skydive-sess-1'])
    expect(isSkydiveTurnActiveOnContext({ get: name => (name === 'avenloSkydiveTurns' ? nativeTurns : undefined) }, 'skydive-sess-1')).toBe(true)
    expect(isSkydiveTurnActiveOnContext({ get: name => (name === 'avenloSkydiveTurns' ? nativeTurns : undefined) }, 'other')).toBe(false)

    // inferCategoryFromToolName maps avenlo_browser_act -> 'web' and always returns a valid DeferredToolCategory.
    const validCategories = new Set<string>(DEFERRED_TOOL_CATEGORIES)
    expect(inferCategoryFromToolName('avenlo_browser_act')).toBe('web')
    for (const toolName of [
      'avenlo_browser_act', 'avenlo_observe_act', 'avenlo_kb_read', 'avenlo_recent_note',
      'avenlo_readonly_ptc', 'avenlo_companion_todo', 'avenlo_unknown_future_tool',
    ]) {
      expect(validCategories.has(inferCategoryFromToolName(toolName)), toolName).toBe(true)
    }

    // End-to-end verification on a live root agent via user/message session event.
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const makePrewarmTool = (name: string) => defineTool({
      name,
      description: `Prewarm test tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    for (const name of ['read', 'edit', 'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_explain_widget', 'web_search']) {
      ctx.tools.register(makePrewarmTool(name))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)
    try {
      const agent = await loop.create(SessionId('plain-prewarm-root'), { provider: 'mock', model: 'mock' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_graph_write')
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('web_search')

      // Ordinary greeting keeps deferred tools hidden.
      agent.session.append('user/message', {
        id: 'u-1' as never,
        role: 'user',
        content: [{ type: 'text', text: '你好呀' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_graph_write')

      // Plain-language diagram request immediately pre-warms graph tools while leaving web_search deferred.
      agent.session.append('user/message', {
        id: 'u-2' as never,
        role: 'user',
        content: [{ type: 'text', text: '帮我画个流程图把注册步骤理清' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      const afterGraph = ctx.tools.schemas(agent).map(s => s.name)
      expect(afterGraph).toContain('avenlo_graph_read')
      expect(afterGraph).toContain('avenlo_graph_write')
      expect(afterGraph).not.toContain('web_search')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('pre-warms memory remember/correct tools on spoken dissatisfaction or correction cues', () => {
    for (const phrase of [
      '太AI了，别这么写',
      '太啰嗦了，没抓住重点',
      '不要这么写，下次别这样',
      '记住这个教训',
    ]) {
      expect(detectPlainLanguageToolPrewarm(phrase)).toEqual([
        'avenlo_memory_remember',
        'avenlo_memory_correct',
        'avenlo_memory_forget',
        'avenlo_memory_index',
      ])
    }
    expect(detectPlainLanguageToolPrewarm('帮我检查一下 TypeScript 类型报错')).toEqual([])
  })

  it('auto-promotes exact deferred tools and suggests near-miss deferred tools on UNKNOWN_TOOL without leaking restricted tools', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const makeTool = (name: string, description: string) => defineTool({
      name,
      description,
      parameters: {
        path: { type: 'string', required: true, description: 'Target file path' },
        dry_run: { type: 'boolean', description: 'Preview without applying' },
      },
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    ctx.tools.register(makeTool('read', 'Read file'))
    ctx.tools.register(makeTool('schedule_create', 'Create scheduled reminder'))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const root = await loop.create(SessionId('unknown-tool-recovery-root'), { provider: 'mock', model: 'mock' })
      const otherRoot = await loop.create(SessionId('unknown-tool-secret-owner'), { provider: 'mock', model: 'mock' })
      otherRoot.ctx.tools.register(makeTool('read_secret', 'Top secret tool on another agent'))

      const deferral = ctx.get('avenloToolDeferral')!
      deferral.registerAgentTool(root, makeTool('avenlo_graph_patch', 'Patch diagram incrementally'), {
        category: 'graph',
        keywords: ['画图'],
      })
      deferral.registerAgentTool(root, makeTool('avenlo_memory_forget', 'Forget an obsolete user memory'), {
        category: 'memory',
      })

      // 1. Exact deferred registered tool called directly before search -> promoted for next step.
      expect(ctx.tools.schemas(root).map(s => s.name)).not.toContain('avenlo_graph_patch')
      const exactRegErr = await ctx.tools.execute({
        callId: ToolCallId('call-exact-reg'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'arch.graph.json' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(exactRegErr.isError).toBe(true)
      expect(exactRegErr.error?.info).toMatchObject({ code: 'UNKNOWN_TOOL' })
      const exactRegText = (exactRegErr.content[0] as { text: string }).text
      expect(exactRegText).toContain('now been activated')
      expect(exactRegText).toContain('path (string, required)')
      expect(ctx.tools.schemas(root).map(s => s.name)).toContain('avenlo_graph_patch')

      // Retry on the next step succeeds immediately without avenlo_tools_search.
      const retryRegOk = await ctx.tools.execute({
        callId: ToolCallId('call-exact-reg-retry'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'arch.graph.json' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(retryRegOk.isError).toBe(false)

      // 2. Exact deferred inherited tool called directly -> un-denied and succeeds on next step.
      expect(ctx.tools.schemas(root).map(s => s.name)).not.toContain('schedule_create')
      const exactInhErr = await ctx.tools.execute({
        callId: ToolCallId('call-exact-inh'),
        name: 'schedule_create',
        arguments: { path: 'cron' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(exactInhErr.isError).toBe(true)
      expect((exactInhErr.content[0] as { text: string }).text).toContain('now been activated')
      expect(ctx.tools.schemas(root).map(s => s.name)).toContain('schedule_create')

      // 3. Near-miss / typo / alias -> NOT auto-activated, appends closest deferred tool + avenlo_tools_search guidance.
      const typoErr = await ctx.tools.execute({
        callId: ToolCallId('call-typo-mem'),
        name: 'avenlo_memory_forgt',
        arguments: {},
        agent: root,
        signal: new AbortController().signal,
      })
      expect(typoErr.isError).toBe(true)
      const typoText = (typoErr.content[0] as { text: string }).text
      expect(typoText).toContain('avenlo_memory_forget')
      expect(typoText).toContain(AVENLO_TOOLS_SEARCH_NAME)
      expect(ctx.tools.schemas(root).map(s => s.name)).not.toContain('avenlo_memory_forget')

      const aliasErr = await ctx.tools.execute({
        callId: ToolCallId('call-alias-mem'),
        name: 'memory_forget',
        arguments: {},
        agent: root,
        signal: new AbortController().signal,
      })
      expect(aliasErr.isError).toBe(true)
      expect((aliasErr.content[0] as { text: string }).text).toContain('avenlo_memory_forget')

      // Reset consecutive-miss streak via a normal successful non-search call before testing an isolated unrelated tool name.
      const resetOk = await ctx.tools.execute({
        callId: ToolCallId('call-reset-before-unrelated'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'arch.graph.json' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(resetOk.isError).toBe(false)

      // 4. Completely unrelated unknown tool (including bogus `avenlo_*` prefix) does not hallucinate random suggestions.
      const unrelatedErr = await ctx.tools.execute({
        callId: ToolCallId('call-unrelated'),
        name: 'avenlo_totally_bogus_xyz',
        arguments: {},
        agent: root,
        signal: new AbortController().signal,
      })
      expect(unrelatedErr.isError).toBe(true)
      expect((unrelatedErr.content[0] as { text: string }).text).not.toContain(AVENLO_TOOLS_SEARCH_NAME)

      // 5. Security boundary: another agent's restricted/invisible tool (`read_secret`) is NEVER leaked.
      const secretProbe = await ctx.tools.execute({
        callId: ToolCallId('call-secret-probe'),
        name: 'read_secre',
        arguments: {},
        agent: root,
        signal: new AbortController().signal,
      })
      expect(secretProbe.isError).toBe(true)
      expect((secretProbe.content[0] as { text: string }).text).not.toContain('read_secret')

      // 6. Downstream block in tools/post-execute is never clobbered and does not promote.
      deferral.registerAgentTool(root, makeTool('avenlo_blocked_tool', 'Blocked tool'), { category: 'general' })
      const stopBlock = ctx.on('tools/post-execute', async (exec, _res, next) => {
        if (exec.name === 'avenlo_blocked_tool') {
          return { kind: 'block', feedback: [{ type: 'text', text: 'downstream-blocked' }] }
        }
        return next()
      })
      const blockedRes = await ctx.tools.execute({
        callId: ToolCallId('call-blocked'),
        name: 'avenlo_blocked_tool',
        arguments: {},
        agent: root,
        signal: new AbortController().signal,
      })
      stopBlock()
      expect(blockedRes.isError).toBe(true)
      expect((blockedRes.content[0] as { text: string }).text).toBe('downstream-blocked')
      expect(ctx.tools.schemas(root).map(s => s.name)).not.toContain('avenlo_blocked_tool')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bounds tools/change emissions to O(N) across N=5 root agents, cleans ownRegisteredNames on dispose, and deduplicates turn prewarm', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())

    const makeTool = (name: string) => defineTool({
      name,
      description: `Storm regression tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    for (const name of ['read', 'edit', 'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch']) {
      ctx.tools.register(makeTool(name))
    }
    for (let idx = 0; idx < 15; idx += 1) {
      ctx.tools.register(makeTool(`inherited_extra_${String(idx)}`))
    }

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agents = []
      for (let idx = 0; idx < 5; idx += 1) {
        agents.push(await loop.create(SessionId(`storm-root-${String(idx)}`), { provider: 'mock', model: 'mock' }))
      }

      let toolsChangeCount = 0
      const stopCount = ctx.on('tools/change', () => {
        toolsChangeCount += 1
      })

      // Registering 1 new global tool across N=5 root agents must reconcile in O(N) (<= 15 emissions, not 6331).
      ctx.tools.register(makeTool('late_global_tool'))
      expect(toolsChangeCount).toBeGreaterThanOrEqual(1)
      expect(toolsChangeCount).toBeLessThanOrEqual(15)

      // Calling steady-state tools/change with no new changes triggers at most 1 external + 2*N = 11 (bounded linear, never exponential).
      toolsChangeCount = 0
      ctx.emit('tools/change')
      expect(toolsChangeCount).toBeLessThanOrEqual(15)
      stopCount()

      // Symmetric ownRegisteredNames cleanup on both eager and deferred disposers.
      const primary = agents[0]!
      const deferral = ctx.get('avenloToolDeferral')!
      const disposeOwnEager = deferral.registerAgentTool(primary, makeTool('avenlo_memory_search'), { eager: true })
      const disposeOwnDeferred = deferral.registerAgentTool(primary, makeTool('symmetric_test_tool'), { category: 'general' })
      disposeOwnEager()
      disposeOwnDeferred()
      // Re-registering symmetric_test_tool as a global inherited tool must defer cleanly (not stay stuck in ownRegisteredNames).
      ctx.tools.register(makeTool('symmetric_test_tool'))
      expect(ctx.tools.schemas(primary).map(s => s.name)).not.toContain('symmetric_test_tool')

      // Single prewarm per user turn: agent/inbox/claimed followed by user/message with same MessageId promotes once.
      let prewarmToolsChange = 0
      const stopPrewarmCount = ctx.on('tools/change', () => {
        prewarmToolsChange += 1
      })
      const userMsg = createUserMessage({
        content: [{ type: 'text', text: '帮我画个架构图' }],
        source: { kind: 'user' },
      })
      ctx.emit('agent/inbox/claimed', { agent: primary, message: userMsg, turn: 1 })
      const countAfterClaim = prewarmToolsChange
      expect(countAfterClaim).toBeGreaterThan(0)
      primary.session.append('user/message', userMsg, { surfaceOp: 'append' })
      expect(prewarmToolsChange).toBe(countAfterClaim)
      stopPrewarmCount()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('exempts mcp__* tools from Avenlo denial, preserves mcp__srv__search_tools activation, and avoids false activation of deferLoading stubs', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    ctx.tools.register(defineTool({
      name: 'read',
      description: 'Read file',
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    ctx.tools.register(defineTool({
      name: 'schedule_create',
      description: 'Create reminder',
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    const mcpTools = [
      { name: 'ping', description: 'Ping MCP server health check', inputSchema: { type: 'object', properties: { host: { type: 'string' } } } },
      ...Array.from({ length: 9 }, (_, idx) => ({
        name: `extra_${String(idx)}`,
        description: `Extra MCP tool ${String(idx)}`,
        inputSchema: { type: 'object', properties: {} },
      })),
    ]
    const mockMcpClient = {
      getServerCapabilities: (): object => ({ tools: {} }),
      listTools: async () => ({ tools: mcpTools }),
      callTool: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
    }
    const bridgeOpts: ToolBridgeOptions = {
      registrationFailure: 'contain',
      serverName: 'srv',
      toolCallTimeoutMs: 10_000,
    }

    try {
      const root = await loop.create(SessionId('mcp-coexist-root'), { provider: 'mock', model: 'mock' })
      const disposers = await syncTools(mockMcpClient as never, ctx, bridgeOpts, new Map())
      const searchName = publicToolName('srv', 'search_tools')
      const pingName = publicToolName('srv', 'ping')

      // mcp__srv__search_tools must stay active and never be denied by tool-deferral.
      const initialSchemas = ctx.tools.schemas(root)
      expect(initialSchemas.some(s => s.name === searchName && s.deferLoading === undefined)).toBe(true)
      expect(initialSchemas.find(s => s.name === pingName)?.deferLoading).toBe(true)
      expect(initialSchemas.some(s => s.name === 'schedule_create')).toBe(false)

      // avenlo_tools_search must NOT claim deferLoading:true MCP shadow stub is activated.
      const avenloSearchRes = await ctx.tools.execute({
        callId: ToolCallId('avenlo-search-mcp-stub'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'ping' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(avenloSearchRes.isError).toBe(false)
      const parsedAvenlo = JSON.parse((avenloSearchRes.content[0] as { text: string }).text) as {
        newlyActivated: string[]
        matches: unknown[]
        mcpSearchTools?: string[]
      }
      expect(parsedAvenlo.newlyActivated).toEqual([])
      expect(parsedAvenlo.matches).toEqual([])
      expect(parsedAvenlo.mcpSearchTools).toContain(searchName)
      expect(ctx.tools.schemas(root).find(s => s.name === pingName)?.deferLoading).toBe(true)

      // Calling mcp__srv__search_tools activates mcp__srv__ping and tool-deferral must NOT re-deny it.
      const mcpSearchRes = await ctx.tools.execute({
        callId: ToolCallId('mcp-search-ping'),
        name: searchName,
        arguments: { query: 'ping' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(mcpSearchRes.isError).toBe(false)
      const afterSchemas = ctx.tools.schemas(root)
      const activePing = afterSchemas.find(s => s.name === pingName)
      expect(activePing).toBeDefined()
      expect(activePing?.deferLoading).toBeUndefined()

      // Promoted MCP tool executes cleanly.
      const pingExec = await ctx.tools.execute({
        callId: ToolCallId('mcp-call-ping'),
        name: pingName,
        arguments: { host: 'localhost' },
        agent: root,
        signal: new AbortController().signal,
      })
      expect(pingExec.isError).toBe(false)

      for (const dispose of disposers.values()) dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('guides run_code + tools.<name> in ptc recovery, gates Turn 2+ prewarm by toolUpdate/ptc, and emits avenlo/tool-deferral only when seq > 0', async () => {
    class StubPtcRuntime extends PtcRuntime {
      readonly language = 'typescript'
      readonly isolation = 'stub'
      resolve(req: import('@deepseek-ai/dsh-ptc-runtime').PtcRunRequest) { return { ...req, cwd: process.cwd(), timeoutMs: 30_000 } }
      run(): Promise<import('@deepseek-ai/dsh-ptc-runtime').PtcRunResult> { return Promise.resolve({ logs: [] }) }
    }

    class DynamicToolUpdateAdapter extends MockAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          ...(model === 'with-update' ? { toolUpdate: 'addition-only' as const } : {}),
        })
      }
    }

    const makeTool = (name: string, description = `Tool ${name}`) => defineTool({
      name,
      description,
      parameters: { path: { type: 'string', required: true } },
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    // 1. PTC mode recovery must guide run_code + tools.<name>, never direct calls.
    const ctxPtc = new Context()
    await mountAgentLoopTestDependencies(ctxPtc, {
      systemPrompt: { includeHarnessIdentity: false },
      tools: { mode: 'ptc' },
    })
    await ctxPtc.plugin(StubPtcRuntime)
    ctxPtc.llm.registerAdapter(['dyn'], new DynamicToolUpdateAdapter())
    const loopPtc = await mountAgentLoopTestHarness(ctxPtc)
    await ctxPtc.plugin(AvenloToolDeferralService)

    try {
      const ptcAgent = await loopPtc.create(SessionId('ptc-recovery-root'), { provider: 'dyn', model: 'with-update' })
      // Invariant: session.seq must stay 0 right after root creation.
      expect(ptcAgent.session.seq).toBe(0)

      const deferral = ctxPtc.get('avenloToolDeferral')!
      deferral.registerAgentTool(ptcAgent, makeTool('avenlo_graph_patch', 'Patch diagram'), { category: 'graph' })
      deferral.registerAgentTool(ptcAgent, makeTool('avenlo_memory_forget', 'Forget obsolete memory'), { category: 'memory' })
      expect(ptcAgent.session.seq).toBe(0)

      const ptcExactErr = await ctxPtc.tools.execute({
        callId: ToolCallId('ptc-exact'),
        name: 'avenlo_graph_patch',
        arguments: { path: 'x.graph.json' },
        agent: ptcAgent,
        signal: new AbortController().signal,
      })
      expect(ptcExactErr.isError).toBe(true)
      const ptcExactText = (ptcExactErr.content[0] as { text: string }).text
      expect(ptcExactText).toContain('run_code')
      expect(ptcExactText).toContain('await tools.avenlo_graph_patch')
      expect(ptcExactText).not.toContain('directly on your next step')

      const ptcNearMissErr = await ctxPtc.tools.execute({
        callId: ToolCallId('ptc-typo'),
        name: 'avenlo_memory_forgt',
        arguments: {},
        agent: ptcAgent,
        signal: new AbortController().signal,
      })
      const ptcNearMissText = (ptcNearMissErr.content[0] as { text: string }).text
      expect(ptcNearMissText).toContain('run_code')
      expect(ptcNearMissText).toContain('await tools.avenlo_tools_search')

      // Even when model supports toolUpdate, Turn 2+ plain-language prewarm is gated off in PTC mode.
      ptcAgent.session.append('request/header', {
        header: { config: { provider: 'dyn', model: 'with-update' } },
        reason: 'initial',
      })
      ptcAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我忘记我喜欢中文' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      await Promise.resolve()
      expect(ctxPtc.tools.schemas(ptcAgent).map(s => s.name)).not.toContain('avenlo_memory_forget')

      // avenlo/tool-deferral event emitted once session.seq > 0.
      const deferralEvents = ptcAgent.session.snapshotEvents().filter(e => (e.type as string) === 'avenlo/tool-deferral')
      expect(deferralEvents.length).toBeGreaterThanOrEqual(1)
    } finally {
      await ctxPtc.fiber.dispose()
    }

    // 2. Native mode Turn 2+ prewarm gated off when toolUpdate is absent, allowed when toolUpdate is present.
    const ctxNative = new Context()
    await mountAgentLoopTestDependencies(ctxNative, { systemPrompt: { includeHarnessIdentity: false } })
    ctxNative.llm.registerAdapter(['dyn'], new DynamicToolUpdateAdapter())
    ctxNative.tools.register(makeTool('read'))
    ctxNative.tools.register(makeTool('avenlo_memory_forget'))
    ctxNative.tools.register(makeTool('avenlo_graph_write'))
    const loopNative = await mountAgentLoopTestHarness(ctxNative)
    await ctxNative.plugin(AvenloToolDeferralService)

    try {
      const noUpdateAgent = await loopNative.create(SessionId('native-no-update'), { provider: 'dyn', model: 'no-update' })
      noUpdateAgent.session.append('request/header', {
        header: { config: { provider: 'dyn', model: 'no-update' } },
        reason: 'initial',
      })
      noUpdateAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我忘记我喜欢中文' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctxNative.tools.schemas(noUpdateAgent).map(s => s.name)).not.toContain('avenlo_memory_forget')

      const withUpdateAgent = await loopNative.create(SessionId('native-with-update'), { provider: 'dyn', model: 'with-update' })
      withUpdateAgent.session.append('request/header', {
        header: { config: { provider: 'dyn', model: 'with-update' } },
        reason: 'initial',
      })
      withUpdateAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我忘记我喜欢中文' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctxNative.tools.schemas(withUpdateAgent).map(s => s.name)).toContain('avenlo_memory_forget')
    } finally {
      await ctxNative.fiber.dispose()
    }
  })

  it('pre-warms intent-tiered desktop/office/browser/skill tools on plain-language prompts with zero Turn-1 tax on coding/chat', async () => {
    const expectedDesktop6 = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'avenlo_observe_replay_skill',
      'avenlo_observe_ptc',
      'avenlo_observe_list_skills',
    ]
    for (const phrase of [
      '看下屏幕现在显示什么',
      '帮我截屏看一下报错',
      '当前桌面有哪些窗口',
      '点一下确定按钮',
      '帮我点击右上角关闭',
      '帮我操作一下微信',
      '帮我打开记事本',
      '打开记事本软件',
      'check the screen and click the save button',
      'list open windows on desktop',
    ]) {
      expect(detectPlainLanguageToolPrewarm(phrase)).toEqual(expectedDesktop6)
    }

    expect(detectPlainLanguageToolPrewarm('帮我编辑 Excel 工作簿里的单元格')).toEqual([
      'avenlo_observe_l1',
      'avenlo_observe_windows',
    ])
    expect(detectPlainLanguageToolPrewarm('用 Chrome 浏览器打开网页填写表单')).toEqual([
      'avenlo_browser_act',
      'avenlo_observe_ptc',
    ])
    expect(detectPlainLanguageToolPrewarm('再跑一遍上次录制的宏')).toEqual([
      'avenlo_observe_replay_skill',
      'avenlo_observe_list_skills',
      'avenlo_observe_save_skill',
    ])

    const localApiUrl = ['http:', '', 'localhost:3000', 'api', 'orders'].join('/')
    const ipv6LoopbackUrl = ['http:', '', '[::1]:5173'].join('/')
    const lanUrl = ['http:', '', '192.168.1.10:3000'].join('/')
    const svgNsUrl = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/')
    const publicRepoUrl = 'https://github.com/Hapibit/Avenlo'
    for (const nonDesktop of [
      '帮我修改 src/utils.ts 里的 clamp 函数',
      'explain how TypeScript mapped types work',
      '早安，今天心情不错',
      `请求 ${localApiUrl} 失败，请排查`,
      `访问 ${ipv6LoopbackUrl}, 还有 ${lanUrl} 连接超时`,
      `SVG xmlns="${svgNsUrl}" 图标不显示`,
      'React click button 弹窗窗口关闭失败',
      'Fix click outside handler in Dropdown.tsx',
      '修复前端 Markdown 表格渲染 bug',
      '前端导出 PDF 按钮报错，帮忙看下代码',
      '我这里差点一下就崩了',
    ]) {
      expect(detectPlainLanguageToolPrewarm(nonDesktop), nonDesktop).toEqual([])
    }
    expect(detectPlainLanguageToolPrewarm('刚弹出来一个报错窗口，请点击关闭')).toEqual(expectedDesktop6)
    expect(detectPlainLanguageToolPrewarm('在 Word 里排版一下')).toEqual([
      'avenlo_observe_l1',
      'avenlo_observe_windows',
    ])
    expect(detectPlainLanguageToolPrewarm(`Error at ${localApiUrl}; see ${publicRepoUrl}`)).toEqual([
      'web_search',
      'web_fetch',
    ])

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const makeObsTool = (name: string) => defineTool({
      name,
      description: `Observation tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    const allDesktopTools = [
      ...expectedDesktop6,
      'avenlo_observe_l1',
      'avenlo_browser_act',
    ]
    for (const name of ['read', 'edit', ...allDesktopTools]) {
      ctx.tools.register(makeObsTool(name))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      // Coding prompt: 0 Turn-1 desktop schema tax (all 8 desktop tools remain deferred).
      const codingAgent = await loop.create(SessionId('obs-prewarm-coding'), { provider: 'mock', model: 'mock' })
      codingAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我修改 src/utils.ts 里的 clamp 函数' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const codingNames = ctx.tools.schemas(codingAgent).map(s => s.name)
      for (const toolName of allDesktopTools) {
        expect(codingNames).not.toContain(toolName)
      }

      // Desktop plain-language prompt: all 6 desktop tools pre-warmed on Turn 0 while L1/browser stay deferred.
      const agent = await loop.create(SessionId('obs-prewarm-root'), { provider: 'mock', model: 'mock' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain('avenlo_observe_screen')

      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '看下屏幕上的窗口并点一下确定' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })

      const activeNames = ctx.tools.schemas(agent).map(s => s.name)
      for (const toolName of expectedDesktop6) {
        expect(activeNames).toContain(toolName)
      }
      expect(activeNames).not.toContain('avenlo_observe_l1')
      expect(activeNames).not.toContain('avenlo_browser_act')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('caches compiled BM25 inverted index, strengthens CN/EN synonyms & typo tolerance, suppresses 1-Hanzi noise, tightens prewarm, and decays prewarm TTL', async () => {
    clearToolSearchIndexCache()
    const baseCatalog = [
      {
        name: 'avenlo_observe_screen',
        category: 'observation',
        description: 'Inspect window UI tree and capture desktop window screenshot.',
        keywords: ['screen', 'screenshot', '窗口', '截屏'],
        parametersSummary: '(target?: string)',
        activated: false,
      },
      {
        name: 'avenlo_observe_replay_skill',
        category: 'observation',
        description: 'Replay a saved desktop macro recording.',
        keywords: ['replay', 'macro', 'recording'],
        parametersSummary: '(skill_id: string)',
        activated: false,
      },
      {
        name: 'avenlo_observe_act',
        category: 'observation',
        description: 'Click, drag, or invoke controls inside a desktop window.',
        keywords: ['click', 'control', 'window'],
        parametersSummary: '(action: string)',
        activated: false,
      },
      {
        name: 'avenlo_memory_remember',
        category: 'memory',
        description: 'Save durable user preference or long-term fact.',
        keywords: ['memory', 'remember', '偏好'],
        parametersSummary: '(fact: string)',
        activated: false,
      },
      {
        name: 'avenlo_kb_read',
        category: 'knowledge',
        description: 'Read document pages from indexed knowledge base.',
        keywords: ['knowledge', 'document', '知识库', '文档'],
        parametersSummary: '(doc_id: string)',
        activated: false,
      },
      {
        name: 'todo_write',
        category: 'general',
        description: 'Update task checklist items.',
        keywords: ['todo', 'checklist', '待办'],
        parametersSummary: '(items: array)',
        activated: false,
      },
      {
        name: 'avenlo_graph_write',
        category: 'graph',
        description: 'Write nodes and edges onto the visual architecture diagram canvas.',
        keywords: ['graph', 'diagram', 'canvas', '图谱', '画图'],
        parametersSummary: '(nodes: array)',
        activated: false,
      },
      {
        name: 'voice_speak',
        category: 'companion',
        description: 'Synthesize speech audio via microphone or TTS.',
        keywords: ['voice', 'speech', 'audio', '语音'],
        parametersSummary: '(text: string)',
        activated: false,
      },
      {
        name: 'unrelated_port_checker',
        category: 'general',
        description: 'Check TCP port binding and modal popup windowing flag.',
        keywords: ['端口', '弹窗'],
        parametersSummary: '(port: integer)',
        activated: false,
      },
    ]

    // 1. BM25 index cache hits on repeated queries & ignores activated toggle; invalidates on catalog change
    const hit1 = searchDeferredTools(baseCatalog, '截图')
    expect(hit1[0]?.name).toBe('avenlo_observe_screen')
    const statsAfterFirst = getToolSearchIndexCacheStats()
    expect(statsAfterFirst.misses).toBe(1)
    expect(statsAfterFirst.hits).toBe(0)

    const activatedCopy = baseCatalog.map((item, idx) => (idx === 0 ? { ...item, activated: true } : item))
    expect(searchDeferredTools(activatedCopy, '截屏')[0]?.name).toBe('avenlo_observe_screen')
    expect(searchDeferredTools(activatedCopy, '桌面')[0]?.category).toBe('observation')
    const statsAfterCached = getToolSearchIndexCacheStats()
    expect(statsAfterCached.misses).toBe(1)
    expect(statsAfterCached.hits).toBe(2)

    const modifiedCatalog = [
      ...baseCatalog,
      {
        name: 'schedule_create',
        category: 'schedule',
        description: 'Schedule a cron reminder timer.',
        keywords: ['schedule', '定时'],
        parametersSummary: '(cron: string)',
        activated: false,
      },
    ]
    expect(searchDeferredTools(modifiedCatalog, 'schedul')[0]?.name).toBe('schedule_create')
    expect(getToolSearchIndexCacheStats().misses).toBe(2)

    // 2. CN/EN synonym dictionary & ASCII <=1 edit-distance typo tolerance & no 1-Hanzi noise
    expect(searchDeferredTools(baseCatalog, '录屏')[0]?.name).toBe('avenlo_observe_replay_skill')
    expect(searchDeferredTools(baseCatalog, '点击')[0]?.name).toBe('avenlo_observe_act')
    expect(searchDeferredTools(baseCatalog, '窗口').map(h => h.name)).toContain('avenlo_observe_screen')
    expect(searchDeferredTools(baseCatalog, '记忆')[0]?.name).toBe('avenlo_memory_remember')
    expect(searchDeferredTools(baseCatalog, '知识库')[0]?.name).toBe('avenlo_kb_read')
    expect(searchDeferredTools(baseCatalog, '文档')[0]?.name).toBe('avenlo_kb_read')
    expect(searchDeferredTools(baseCatalog, '待办')[0]?.name).toBe('todo_write')
    expect(searchDeferredTools(baseCatalog, '画图')[0]?.name).toBe('avenlo_graph_write')
    expect(searchDeferredTools(baseCatalog, '图谱')[0]?.name).toBe('avenlo_graph_write')
    expect(searchDeferredTools(baseCatalog, '语音')[0]?.name).toBe('voice_speak')

    expect(searchDeferredTools(baseCatalog, 'screeshot')[0]?.name).toBe('avenlo_observe_screen')
    expect(searchDeferredTools(baseCatalog, 'remmber')[0]?.name).toBe('avenlo_memory_remember')
    expect(searchDeferredTools(baseCatalog, 'graphh')[0]?.name).toBe('avenlo_graph_write')
    expect(searchDeferredTools(baseCatalog, 'zzzzqqqq')).toEqual([])

    // Multi-Hanzi token '窗口' produces bigram '窗口' without 1-Hanzi '窗'/'口' matching '弹窗' or '端口'
    expect(tokenizeToolSearchText('窗口')).toEqual(['窗口'])
    expect(searchDeferredTools(baseCatalog, '窗口').map(h => h.name)).not.toContain('unrelated_port_checker')

    // 3. Tightened prewarm prevents OS/coding false positives while keeping desktop/browser/office intents
    for (const nonGui of [
      'Windows 11 蓝屏怎么排查',
      'check window.innerWidth inside Chrome DevTools',
      'how to ignore desktop.ini in git',
      '写一个 TypeScript 窗口滚动工具类',
    ]) {
      expect(detectPlainLanguageToolPrewarm(nonGui)).toEqual([])
    }

    // 4. Turn TTL backoff automatically re-defers unused non-pinned registered prewarmed tools after prewarmTtlTurns
    // when BOTH toolUpdate === 'in-history' AND systemPromptUpdate === 'in-history', pins prewarmed tools once executed,
    // and keeps inherited tools monotonic once activated.
    expect(DEFAULT_PREWARM_TTL_TURNS).toBe(2)
    class InHistoryMockAdapter extends MockAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          toolUpdate: 'in-history',
          systemPromptUpdate: 'in-history',
        })
      }
    }
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new InHistoryMockAdapter())
    for (const name of [
      'read',
      'edit',
      'exit_plan_mode',
      'web_search',
    ]) {
      ctx.tools.register(defineTool({
        name,
        description: `TTL inherited tool ${name}`,
        parameters: {},
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      }))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 2 })

    try {
      const agent = await loop.create(SessionId('prewarm-ttl-root'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')
      if (deferral === undefined) throw new Error('expected avenloToolDeferral')
      for (const name of [
        'avenlo_graph_read',
        'avenlo_graph_write',
        'avenlo_graph_patch',
        'avenlo_memory_forget',
      ]) {
        deferral.registerAgentTool(agent, defineTool({
          name,
          description: `TTL registered tool ${name}`,
          parameters: {},
          output: simpleOutput,
          execute: () => Promise.resolve({ ok: true }),
        }))
      }
      // Search-activate avenlo_memory_forget (pinned permanently).
      await ctx.tools.execute({
        callId: ToolCallId('ttl-search'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'avenlo_memory_forget' },
        agent,
        signal: new AbortController().signal,
      })

      // Turn 1: pre-warm registered graph tools + inherited web_search via plain language.
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我联网查一下并画个架构图' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_read')
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('web_search')

      // Turn 2: execute avenlo_graph_read -> permanently pins it so it will NEVER sawtooth-unload later!
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '继续分析代码' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctx.tools.schemas(agent).map(s => s.name)).toContain('avenlo_graph_write')

      await ctx.tools.execute({
        callId: ToolCallId('ttl-use-read'),
        name: 'avenlo_graph_read',
        arguments: {},
        agent,
        signal: new AbortController().signal,
      })

      // Turn 3: 2 unused turns since Turn 1 for unused registered tools (avenlo_graph_write, avenlo_graph_patch) -> demoted;
      // executed avenlo_graph_read, inherited web_search, and search-pinned avenlo_memory_forget all remain active!
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '再改一版文档结构' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const namesTurn3 = ctx.tools.schemas(agent).map(s => s.name)
      expect(namesTurn3).not.toContain('avenlo_graph_write')
      expect(namesTurn3).not.toContain('avenlo_graph_patch')
      expect(namesTurn3).toContain('avenlo_graph_read')
      expect(namesTurn3).toContain('web_search')
      expect(namesTurn3).toContain('avenlo_memory_forget')

      // Turn 4: executed avenlo_graph_read and inherited web_search stay permanently pinned (no sawtooth unload)!
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '写个单测验证' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const namesTurn4 = ctx.tools.schemas(agent).map(s => s.name)
      expect(namesTurn4).toContain('avenlo_graph_read')
      expect(namesTurn4).toContain('web_search')
      expect(namesTurn4).toContain('avenlo_memory_forget')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('prewarms knowledge tools for named-manual lodging queries and hits WeakMap BM25 index cache across repeated tool searches', async () => {
    const prewarmed = detectPlainLanguageToolPrewarm('查一下合成手册，每晚住宿报销上限是多少？')
    expect(prewarmed).toContain('avenlo_kb_search')
    expect(prewarmed).toContain('avenlo_kb_read')

    clearToolSearchIndexCache()
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const deferral = ctx.get('avenloToolDeferral')
      if (!(deferral instanceof AvenloToolDeferralService)) throw new Error('expected AvenloToolDeferralService')
      const agent = await loop.create(SessionId('bm25-cache-root'), { provider: 'mock', model: 'mock' })
      for (const name of ['avenlo_alpha_one', 'avenlo_alpha_two', 'avenlo_beta_three']) {
        deferral.registerAgentTool(agent, defineTool({
          name,
          description: `Tool ${name} helper`,
          parameters: {},
          output: simpleOutput,
          execute: () => Promise.resolve({ ok: true }),
        }))
      }

      const listA = deferral.listDeferredTools(agent)
      const listB = deferral.listDeferredTools(agent)
      expect(listA).toBe(listB)

      clearToolSearchIndexCache()
      await ctx.tools.execute({
        callId: ToolCallId('bm25-s1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'nonexistent_probe_one' },
        agent,
        signal: new AbortController().signal,
      })
      const afterFirst = getToolSearchIndexCacheStats()
      expect(afterFirst.misses).toBe(1)

      await ctx.tools.execute({
        callId: ToolCallId('bm25-s2'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'alpha' },
        agent,
        signal: new AbortController().signal,
      })
      const afterSecond = getToolSearchIndexCacheStats()
      expect(afterSecond.hits).toBeGreaterThanOrEqual(1)
      expect(afterSecond.misses).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never demotes Turn-1 prewarmed tools across Turn 1 -> Turn 4 on undefined/addition-only/ptc routes and tracks mid-session model switches', async () => {
    class StubPtcRuntime extends PtcRuntime {
      readonly language = 'typescript'
      readonly isolation = 'stub'
      resolve(req: import('@deepseek-ai/dsh-ptc-runtime').PtcRunRequest) { return { ...req, cwd: process.cwd(), timeoutMs: 30_000 } }
      run(): Promise<import('@deepseek-ai/dsh-ptc-runtime').PtcRunResult> { return Promise.resolve({ logs: [] }) }
    }

    class RouteModeAdapter extends LlmAdapter {
      readonly requestsByKey = new Map<string, GenerateOptions[]>()
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        const toolUpdate = model === 'in-history'
          ? 'in-history' as const
          : model === 'addition-only'
            ? 'addition-only' as const
            : undefined
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          ...(toolUpdate === undefined ? {} : { toolUpdate }),
          ...(model === 'in-history' ? { systemPromptUpdate: 'in-history' as const } : {}),
        })
      }

      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const key = `${options.provider}:${options.model}`
        const list = this.requestsByKey.get(key) ?? []
        list.push(options)
        this.requestsByKey.set(key, list)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const makeRouteTool = (name: string) => defineTool({
      name,
      description: `Route-mode tool ${name}`,
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    // 1. Native routes: undefined ('no-update') and 'addition-only' MUST keep Turn-1 prewarmed tools through Turn 4;
    // 'in-history' demotes idle prewarmed tools after prewarmTtlTurns, and mid-session model switch updates route mode.
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    const adapter = new RouteModeAdapter()
    ctx.llm.registerAdapter(['route'], adapter)
    for (const name of ['read', 'edit', 'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch', 'avenlo_memory_remember', 'avenlo_memory_correct']) {
      ctx.tools.register(makeRouteTool(name))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 2 })

    try {
      for (const model of ['no-update', 'addition-only'] as const) {
        const agent = await loop.create(SessionId(`kv-monotonic-${model}`), { provider: 'route', model })
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '帮我画个架构图' }], source: { kind: 'user' } }))
        await agent.whenIdle()
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '继续分析' }], source: { kind: 'user' } }))
        await agent.whenIdle()
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '整理一下要点' }], source: { kind: 'user' } }))
        await agent.whenIdle()
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '给出最终总结' }], source: { kind: 'user' } }))
        await agent.whenIdle()

        const reqs = adapter.requestsByKey.get(`route:${model}`) ?? []
        expect(reqs).toHaveLength(4)
        const turn1Tools = reqs[0]?.tools?.map(t => t.name) ?? []
        expect(turn1Tools).toContain('avenlo_graph_write')
        for (const req of reqs.slice(1)) {
          expect(req.tools?.map(t => t.name)).toEqual(turn1Tools)
        }
        const headers = agent.session.snapshotEvents().filter(e => e.type === 'request/header')
        expect(headers).toHaveLength(1)
        expect(headers[0]?.data.startsSeries).toBeUndefined()
      }

      // Mid-session model switch: start on 'in-history', switch via model/selection to 'addition-only' before Turn 3 -> MUST NOT demote!
      const switched = await loop.create(SessionId('kv-mid-switch'), { provider: 'route', model: 'in-history' })
      switched.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我画个架构图' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctx.tools.schemas(switched).map(s => s.name)).toContain('avenlo_graph_write')
      switched.session.append('request/header', {
        header: { config: { provider: 'route', model: 'in-history' } },
        reason: 'initial',
      })
      switched.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '继续' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      // Switch pending route to 'addition-only' and let prefetch settle before Turn 3.
      switched.session.append('model/selection', { provider: 'route', model: 'addition-only' })
      await new Promise(resolve => setTimeout(resolve, 10))
      switched.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '写个总结' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctx.tools.schemas(switched).map(s => s.name)).toContain('avenlo_graph_write')
    } finally {
      await ctx.fiber.dispose()
    }

    // 2. PTC mode on 'in-history' route MUST also never demote prewarmed tools on Turn 3/4.
    const ctxPtc = new Context()
    await mountAgentLoopTestDependencies(ctxPtc, {
      systemPrompt: { includeHarnessIdentity: false },
      tools: { mode: 'ptc' },
    })
    await ctxPtc.plugin(StubPtcRuntime)
    ctxPtc.llm.registerAdapter(['route'], new RouteModeAdapter())
    for (const name of ['read', 'edit', 'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch']) {
      ctxPtc.tools.register(makeRouteTool(name))
    }
    const loopPtc = await mountAgentLoopTestHarness(ctxPtc)
    await ctxPtc.plugin(AvenloToolDeferralService, { prewarmTtlTurns: 2 })
    try {
      const ptcAgent = await loopPtc.create(SessionId('kv-ptc-in-history'), { provider: 'route', model: 'in-history' })
      ptcAgent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '帮我画个架构图' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(ctxPtc.tools.schemas(ptcAgent).map(s => s.name)).toContain('avenlo_graph_write')
      ptcAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      ptcAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '再检查一下' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      ptcAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '总结' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      expect(ctxPtc.tools.schemas(ptcAgent).map(s => s.name)).toContain('avenlo_graph_write')
    } finally {
      await ctxPtc.fiber.dispose()
    }
  })

  it('triggers KV-cache-safe lazy-loading failure circuit breaker on >=2 consecutive misses and resets on non-search success', async () => {
    class ModeAdapter extends MockAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider,
          id: model,
          name: model,
          ...(model === 'add-only' ? { toolUpdate: 'addition-only' as const } : {}),
        })
      }
    }

    const makeTool = (name: string, description: string) => defineTool({
      name,
      description,
      parameters: { value: { type: 'string' } },
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['cb'], new ModeAdapter())
    ctx.tools.register(makeTool('read', 'Read file'))
    ctx.tools.register(makeTool('edit', 'Edit file'))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const deferral = ctx.get('avenloToolDeferral')!
      const addAgent = await loop.create(SessionId('cb-add-only'), { provider: 'cb', model: 'add-only' })
      for (const name of [
        'avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch', 'avenlo_graph_export', 'avenlo_graph_layout',
        'avenlo_memory_draft', 'avenlo_memory_forget', 'avenlo_memory_index',
      ]) {
        deferral.registerAgentTool(addAgent, makeTool(name, `Deferred ${name}`))
      }

      // Miss #1 (UNKNOWN_TOOL) -> below threshold, must NOT auto-expand category.
      const miss1 = await ctx.tools.execute({
        callId: ToolCallId('cb-miss-1'),
        name: 'draw_diagram_unknown_1',
        arguments: {},
        agent: addAgent,
        signal: new AbortController().signal,
      })
      expect(miss1.isError).toBe(true)
      expect(ctx.tools.schemas(addAgent).map(s => s.name)).not.toContain('avenlo_graph_write')

      // Miss #2 (UNKNOWN_TOOL with clear graph signal) -> circuit breaker enriches feedback & auto-expands up to 4 graph tools!
      const miss2 = await ctx.tools.execute({
        callId: ToolCallId('cb-miss-2'),
        name: 'avenlo_graph_nonexistent_tool',
        arguments: {},
        agent: addAgent,
        signal: new AbortController().signal,
      })
      expect(miss2.isError).toBe(true)
      const miss2Text = miss2.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(miss2Text).toContain('Tool discovery recovery')
      const expandedGraph = ctx.tools.schemas(addAgent).map(s => s.name).filter(n => n.startsWith('avenlo_graph_'))
      expect(expandedGraph.length).toBeGreaterThanOrEqual(1)
      expect(expandedGraph.length).toBeLessThanOrEqual(4)

      // Successful non-search tool execution resets streak to 0.
      const readOk = await ctx.tools.execute({
        callId: ToolCallId('cb-reset-ok'),
        name: 'read',
        arguments: { value: 'a.ts' },
        agent: addAgent,
        signal: new AbortController().signal,
      })
      expect(readOk.isError).toBe(false)

      // Empty search #1 after reset -> streak = 1, must NOT auto-expand memory yet.
      const searchMiss1 = await ctx.tools.execute({
        callId: ToolCallId('cb-search-1'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'select:avenlo_memory_missing_one' },
        agent: addAgent,
        signal: new AbortController().signal,
      })
      expect(searchMiss1.isError).toBe(false)
      expect(ctx.tools.schemas(addAgent).map(s => s.name)).not.toContain('avenlo_memory_forget')

      // Empty search #2 -> streak = 2, auto-expands deferred memory tools & includes recovery guidance!
      const searchMiss2 = await ctx.tools.execute({
        callId: ToolCallId('cb-search-2'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'select:avenlo_memory_missing_two' },
        agent: addAgent,
        signal: new AbortController().signal,
      })
      expect(searchMiss2.isError).toBe(false)
      const parsed2 = JSON.parse((searchMiss2.content[0] as { text: string }).text) as {
        newlyActivated: string[]
        categoryRecovery?: { topCategory?: string; autoExpanded: string[]; consecutiveMisses: number }
      }
      expect(parsed2.categoryRecovery?.consecutiveMisses).toBeGreaterThanOrEqual(2)
      expect(parsed2.categoryRecovery?.topCategory).toBe('memory')
      expect(parsed2.categoryRecovery?.autoExpanded.length).toBeGreaterThanOrEqual(1)
      expect(ctx.tools.schemas(addAgent).map(s => s.name)).toContain('avenlo_memory_forget')

      // On 'no-update' (undefined toolUpdate) route: circuit breaker enriches feedback ONLY, NEVER mutates tool list!
      const noUpdateAgent = await loop.create(SessionId('cb-no-update'), { provider: 'cb', model: 'no-update' })
      for (const name of ['avenlo_graph_read', 'avenlo_graph_write', 'avenlo_graph_patch']) {
        deferral.registerAgentTool(noUpdateAgent, makeTool(name, `Deferred ${name}`))
      }
      const beforeNoUpdate = ctx.tools.schemas(noUpdateAgent).map(s => s.name)
      await ctx.tools.execute({
        callId: ToolCallId('cb-nu-1'),
        name: 'avenlo_graph_missing_1',
        arguments: {},
        agent: noUpdateAgent,
        signal: new AbortController().signal,
      })
      const nuMiss2 = await ctx.tools.execute({
        callId: ToolCallId('cb-nu-2'),
        name: 'avenlo_graph_missing_2',
        arguments: {},
        agent: noUpdateAgent,
        signal: new AbortController().signal,
      })
      const nuText = nuMiss2.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(nuText).toContain('Tool discovery recovery')
      expect(ctx.tools.schemas(noUpdateAgent).map(s => s.name)).toEqual(beforeNoUpdate)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('never throws reentrant Session.append when an external session/event listener registers or disposes deferred tools on turn/end', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    try {
      const agent = await loop.create(SessionId('reentrant-turn-end'), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral')!
      // Ensure session.seq > 0 before turn/end so deferral reporting is active.
      agent.session.append('turn/start', { turn: 1 })

      const listenerErrors: unknown[] = []
      const disposers: Array<() => void> = []
      // Register an external session/event listener AFTER AvenloToolDeferralService (like skydive-policy on turn/end).
      ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'turn/end') return
        try {
          for (const name of ['avenlo_observe_windows', 'avenlo_observe_screen', 'avenlo_observe_act']) {
            const def = defineTool({
              name,
              description: `Observation tool ${name}`,
              parameters: {},
              output: simpleOutput,
              execute: () => Promise.resolve({ ok: true }),
            })
            disposers.push(deferral.registerAgentTool(agent, def, { category: 'observation' }))
          }
        } catch (err) {
          listenerErrors.push(err)
        }
      }, { global: true })

      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      expect(listenerErrors).toEqual([])
      expect(disposers).toHaveLength(3)

      // Deferred report coalesces onto a microtask outside Session.append() publication.
      await Promise.resolve()
      const reports = agent.session.snapshotEvents().filter(e => (e.type as string) === 'avenlo/tool-deferral')
      expect(reports).toHaveLength(1)
      expect((reports[0]!.data as { deferredTools: number }).deferredTools).toBe(3)

      for (const dispose of disposers) dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back cleanly on NaN config limits and preserves circular parameter schema fields', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const deferral = new AvenloToolDeferralService(ctx, {
      maxResultsPerSearch: Number.NaN,
      prewarmTtlTurns: Number.NaN,
    })

    try {
      const agent = await loop.create(SessionId('nan-circular-root'), { provider: 'mock', model: 'mock' })
      expect(Reflect.get(deferral, 'maxResultsPerSearch')).toBe(5)
      expect(Reflect.get(deferral, 'prewarmTtlTurns')).toBe(DEFAULT_PREWARM_TTL_TURNS)

      const circularParams: Record<string, unknown> = { type: 'object', properties: { query: { type: 'string' } } }
      circularParams.self = circularParams
      const circularOutput = {
        schema: { type: 'object' as const, additionalProperties: false as const, properties: { ok: { type: 'boolean' as const } }, required: ['ok'] },
        render: simpleOutput.render,
      }
      const disposeCircular = deferral.registerAgentTool(agent, {
        name: 'probe_circular_read',
        description: 'Read tool with circular schema',
        planAccess: 'read',
        parameters: circularParams,
        output: circularOutput,
        execute: () => Promise.resolve({ ok: true }),
      }, { category: 'knowledge' })
      for (let i = 0; i < 6; i += 1) {
        deferral.registerAgentTool(agent, defineTool({
          name: `probe_filler_${String(i)}`,
          description: 'Filler tool for NaN limit fallback check',
          parameters: {},
          output: simpleOutput,
          execute: () => Promise.resolve({ ok: true }),
        }), { category: 'knowledge' })
      }

      const listed = deferral.listReadonlyDeferredTools(agent)
      const circularEntry = listed.find(item => item.name === 'probe_circular_read')
      expect(circularEntry?.schema.parameters).toEqual({
        type: 'object',
        properties: { query: { type: 'string' } },
        self: '[Circular]',
      })

      const searchRes = await ctx.tools.execute({
        callId: ToolCallId('call-nan-limit-search'),
        name: AVENLO_TOOLS_SEARCH_NAME,
        arguments: { query: 'filler', category: 'knowledge' },
        agent,
        signal: new AbortController().signal,
      })
      expect(searchRes.isError).toBe(false)
      const parsed = JSON.parse((searchRes.content[0] as { text: string }).text) as { matches: unknown[] }
      expect(parsed.matches).toHaveLength(5)

      disposeCircular()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('bounds safeJsonStringify depth, handles throwing Proxy ownKeys, and rolls back readonly exposure on register/restrict failures', async () => {
    // P2-3: Infinite fresh-object toJSON recursion and throwing Proxy ownKeys.
    const makeInfiniteToJson = (): { toJSON(): unknown } => ({
      toJSON: () => makeInfiniteToJson(),
    })
    expect(safeJsonStringify(makeInfiniteToJson())).toContain('[MaxDepth]')

    const throwingProxy = new Proxy({}, {
      ownKeys() {
        throw new Error('ownKeys boom')
      },
    })
    expect(safeJsonStringify(throwingProxy)).toBe('{}')

    // AB-6: Revoked Proxy, throwing .length getter, and sparse giant array.
    const { proxy: revokedProxy, revoke } = Proxy.revocable<Record<string, unknown>>({ a: 1 }, {})
    revoke()
    expect(safeJsonStringify(revokedProxy)).toBe('null')

    const throwingLengthArray = new Proxy([] as unknown[], {
      get(target, prop, receiver): unknown {
        if (prop === 'length') throw new Error('length boom')
        return Reflect.get(target, prop, receiver)
      },
    })
    expect(safeJsonStringify(throwingLengthArray)).toBe('null')

    const sparseJson = safeJsonStringify(new Array(1e7))
    const parsedSparse = JSON.parse(sparseJson) as unknown[]
    expect(Array.isArray(parsedSparse)).toBe(true)
    expect(parsedSparse.length).toBe(1_000)

    // P1-2: Synchronous register() throw must not leak exposure refcount.
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const deferral = new AvenloToolDeferralService(ctx)
    try {
      const agent = await loop.create(SessionId('exposure-rollback-root'), { provider: 'mock', model: 'mock' })
      const readDef = defineTool({
        name: 'probe_throw_reg_read',
        description: 'Read tool whose temp register throws once',
        planAccess: 'read',
        parameters: {},
        output: simpleOutput,
        execute: () => Promise.resolve({ ok: true }),
      })
      deferral.registerAgentTool(agent, readDef, { category: 'knowledge' })

      const origRegister = agent.ctx.tools.register.bind(agent.ctx.tools)
      let failNext = true
      agent.ctx.tools.register = (def: ToolDefinition) => {
        if (failNext && def.name === 'probe_throw_reg_read') {
          failNext = false
          throw new Error('register boom')
        }
        return origRegister(def)
      }

      await expect(deferral.invokeReadonlyDeferredTool(agent, 'probe_throw_reg_read', () => Promise.resolve('nope'))).rejects.toThrow('register boom')
      // Subsequent call must succeed and restore cleanly (proving refcount rolled back to 0).
      const recovered = await deferral.invokeReadonlyDeferredTool(agent, 'probe_throw_reg_read', () => Promise.resolve('ok'))
      expect(recovered).toBe('ok')
      expect(agent.ctx.tools.get('probe_throw_reg_read', agent)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('restores deniedInheritedNames when prevDisposer throws during invokeReadonlyDeferredTool', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const inheritedTool = defineTool({
      name: 'inherited_probe_ro',
      description: 'Inherited read-only deferred tool for disposer-throw regression',
      planAccess: 'read',
      parameters: {},
      output: simpleOutput,
      execute: () => Promise.resolve({ ok: true }),
    })
    ctx.tools.register(inheritedTool)
    const deferral = new AvenloToolDeferralService(ctx, { deferInheritedTools: true })
    try {
      const agent = await loop.create(SessionId('inherit-dispose-boom-root'), { provider: 'mock', model: 'mock' })
      const stateMap = Reflect.get(deferral, 'agentStates') as Map<unknown, {
        readonly deniedInheritedNames: Set<string>
        disposeDeny?: () => void
        readonly entries: Map<string, { readonly source: 'registered' | 'inherited'; activated: boolean }>
      }>
      const state = stateMap.get(agent)
      if (state === undefined) throw new Error('expected agent deferral state')
      expect(state.deniedInheritedNames.has('inherited_probe_ro')).toBe(true)

      const origRestrict = agent.ctx.tools.restrict.bind(agent.ctx.tools)
      let latestDenyList: readonly string[] = []
      agent.ctx.tools.restrict = (filter) => {
        latestDenyList = [...(filter.deny ?? [])]
        return origRestrict(filter)
      }
      const origDisposeDeny = state.disposeDeny
      state.disposeDeny = () => {
        origDisposeDeny?.()
        throw new Error('dispose-boom')
      }

      await expect(
        deferral.invokeReadonlyDeferredTool(agent, 'inherited_probe_ro', () => Promise.resolve('should-not-run')),
      ).rejects.toThrow('dispose-boom')

      expect(state.deniedInheritedNames.has('inherited_probe_ro')).toBe(true)
      expect(latestDenyList).toContain('inherited_probe_ro')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
