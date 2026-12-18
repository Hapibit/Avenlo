import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { LlmAdapter, ToolCallId, createUserMessage, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import FsSandbox from '@deepseek-ai/dsh-fs-sandbox'
import SandboxLocal from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import PwshSandbox from '@deepseek-ai/dsh-pwsh-sandbox'
import BashSandbox from '@deepseek-ai/dsh-bash-sandbox'
import JobsLocal from '@deepseek-ai/dsh-jobs-local'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import GoalService from '@deepseek-ai/dsh-goal'
import SkillService from '@deepseek-ai/dsh-skill'
import SubagentRegistry from '@deepseek-ai/dsh-subagent'
import SubagentModelSelectionSettings from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import WebService from '@deepseek-ai/dsh-web'
import * as WebSearchDeepseek from '@deepseek-ai/dsh-web-search-deepseek'
import * as WebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import Commands from '@deepseek-ai/dsh-commands'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import PtcRuntimeNode from '@deepseek-ai/dsh-ptc-runtime-node'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import StorageService from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolWorkingDirectory from '@deepseek-ai/dsh-tool-working-directory'
import * as AvenloMemory from '@deepseek-ai/dsh-avenlo-memory'
import * as AvenloGraph from '@deepseek-ai/dsh-avenlo-graph'
import * as AvenloCompanion from '@deepseek-ai/dsh-avenlo-companion'
import * as AvenloPet from '@deepseek-ai/dsh-avenlo-pet'
import * as AvenloObservation from '@deepseek-ai/dsh-avenlo-observation'
import * as AvenloPractice from '@deepseek-ai/dsh-avenlo-practice'
import * as AvenloKnowledge from '@deepseek-ai/dsh-avenlo-knowledge/raglite'
import * as explainPlugin from '../src/index.ts'
import AvenloToolDeferralService, {
  AVENLO_TOOLS_SEARCH_NAME,
  type AvenloToolDeferralConfig,
  measureToolDeferralSavings,
} from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly toolUpdateMode: 'addition-only' | 'in-history' | undefined

  constructor(toolUpdateMode?: 'addition-only' | 'in-history') {
    super()
    this.toolUpdateMode = toolUpdateMode
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...(this.toolUpdateMode === undefined ? {} : { toolUpdate: this.toolUpdateMode }),
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function bootRealPresetRuntime(
  cleanups: (() => Promise<void> | void)[],
  deferralConfig: AvenloToolDeferralConfig,
  options: { readonly enableObservationControl?: boolean } = {},
) {
  const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))
  const tempHome = mkdtempSync(join(tmpdir(), 'dsh-explain-preset-'))
  const prevHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = tempHome
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  ctx.baseUrl = pathToFileURL(join(repoRoot, 'packages/bundle/web-app/package.json')).href
  await ctx.plugin(Loader)
  ctx.loader.internal = undefined
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, {
    workingDirectory: false,
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  const bailianAdapter = new MockAdapter()
  const deepseekAdapter = new MockAdapter('addition-only')
  ctx.llm.registerAdapter(['mock'], new MockAdapter())
  ctx.llm.registerAdapter(['aliyun-bailian'], bailianAdapter)
  ctx.llm.registerAdapter(['deepseek-official'], deepseekAdapter)
  ctx.provide('cordisInspect', {
    list: () => [],
    query: () => Promise.resolve([]),
  } as never)
  await ctx.plugin(PluginState)
  await ctx.plugin(StorageService)
  await ctx.plugin(StorageJson, { root: join(tempHome, 'storages') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(JsonlSessionPersistence, { root: join(tempHome, 'sessions') })
  ctx.provide('sessionController', {
    create: () => { throw new Error('unused in probe') },
    resolveAgent: () => { throw new Error('unused in probe') },
  } as never)
  await ctx.plugin(SubprocessLocal)
  await ctx.plugin(SandboxLocal)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: repoRoot })
  await ctx.plugin(FsSandbox)
  await ctx.plugin(WorkingDirectory)
  if (process.platform === 'win32') await ctx.plugin(PwshSandbox)
  else await ctx.plugin(BashSandbox)
  await ctx.plugin(UserApproval, { policy: 'ask' })
  await ctx.plugin(ShellEnv)
  await ctx.plugin(JobsLocal)
  await ctx.plugin(Commands)
  await ctx.plugin(ScheduleService)
  await ctx.plugin(GoalService)
  await ctx.plugin(SkillService)
  await ctx.plugin(SubagentRegistry)
  await ctx.plugin(SubagentModelSelectionSettings)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(UserQuestions)
  await ctx.plugin(WebService, { searchProvider: 'deepseek-official', fetchProvider: 'http' })
  await ctx.plugin(WebSearchDeepseek, { apiKeyEnv: 'DEEPSEEK_API_KEY' })
  await ctx.plugin(WebFetchHttp)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(PtcRuntimeNode)
  await ctx.plugin(ToolWorkingDirectory)

  await ctx.plugin(AvenloToolDeferralService, deferralConfig)
  await ctx.plugin(AvenloMemory, { recallStrategy: 'model-first' })
  await ctx.plugin(AvenloKnowledge)
  await ctx.plugin(AvenloGraph)
  await ctx.plugin(AvenloCompanion)
  await ctx.plugin(AvenloPet, { autoProvisionBuiltin: true })
  if (options.enableObservationControl === true) {
    ctx.provide('avenloObservationBackend', {
      supportsZoom: true,
      listWindows: async () => [],
      inspectScreen: async () => ({ target: 'screen', windows: [] }),
      zoomRegion: async () => ({
        target: 'screen',
        cropRect: { x: 0, y: 0, width: 100, height: 100 },
        imageWidth: 100,
        imageHeight: 100,
        screenshotPng: Buffer.alloc(0),
      }),
      performAction: async () => ({ performed: 'click' }),
    } as never)
  }
  await ctx.plugin(AvenloObservation, { enableControl: options.enableObservationControl === true })
  await ctx.plugin(explainPlugin)
  await ctx.plugin(AvenloPractice)

  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })

  for (const presetName of ['standard', 'super-agent', 'ptc', 'cordis', 'minimal'] as const) {
    const patches = loadOverlayPatches(`preset-${presetName}`, join(repoRoot, `packages/bundle/web-app/presets/${presetName}.patch.yml`))
    const row = patches.flatMap(pt => pt.insert ?? []).find(r => r.id === `preset-${presetName}`)
    await ctx.agentPresets.register(row!.config as PresetDefinition)
  }

  return { ctx, repoRoot, bailianAdapter, deepseekAdapter }
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

describe('real booted standard & super-agent preset deferral integration', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  it('achieves >= 80% Turn-1 schema reduction on real standard & super-agent agents and supports 1-hop activation', async () => {
    const fullRuntime = await bootRealPresetRuntime(cleanups, { enabled: false })
    const deferredRuntime = await bootRealPresetRuntime(cleanups, { enabled: true })

    for (const presetName of ['standard', 'super-agent'] as const) {
      const fullHandle = await fullRuntime.ctx.agents.create({
        sessionId: SessionId(`full-${presetName}`),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: fullRuntime.repoRoot },
        setup: async (agentCtx) => { await fullRuntime.ctx.agentPresets.mount(agentCtx, presetName) },
      })
      const fullSchemas = fullRuntime.ctx.tools.schemas(fullHandle.agent)
      const fullBytes = fullSchemas.reduce((acc, s) => acc + jsonBytes(s), 0)
      const staticReport = measureToolDeferralSavings(fullSchemas)
      await fullHandle.dispose()

      const defHandle = await deferredRuntime.ctx.agents.create({
        sessionId: SessionId(`deferred-${presetName}`),
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: deferredRuntime.repoRoot },
        setup: async (agentCtx) => { await deferredRuntime.ctx.agentPresets.mount(agentCtx, presetName) },
      })
      const agent = defHandle.agent
      const turn1Schemas = deferredRuntime.ctx.tools.schemas(agent)
      const turn1Names = turn1Schemas.map(s => s.name)
      const turn1Bytes = turn1Schemas.reduce((acc, s) => acc + jsonBytes(s), 0)
      const savedPercent = Number((((fullBytes - turn1Bytes) / fullBytes) * 100).toFixed(1))

      console.log(`\n[${presetName}] full=${fullSchemas.length} tools (${fullBytes} B) -> Turn-1=${turn1Schemas.length} tools (${turn1Bytes} B), saved=${savedPercent}%`)
      for (const s of [...turn1Schemas].sort((a, b) => jsonBytes(b) - jsonBytes(a))) {
        console.log(`  EAGER ${s.name.padEnd(28)} ${String(jsonBytes(s)).padStart(5)} B`)
      }

      // Full mounted toolset: 76+ tools (~81 KB); Turn-1 keeps core file coding,
      // core memory (search/remember/correct), discovery search, and own-scoped subagent (<= 10 tools, >= 80% reduction).
      expect(fullSchemas.length).toBeGreaterThanOrEqual(69)
      expect(staticReport.deferredTools).toBeGreaterThanOrEqual(62)
      expect(turn1Schemas.length).toBeLessThanOrEqual(10)
      expect(savedPercent).toBeGreaterThanOrEqual(80)

      // Essential file coding, Turn-1 memory recall/write/correct, and discovery search stay eager.
      for (const eagerName of [
        'read', 'write', 'edit', 'glob', 'grep',
        AVENLO_TOOLS_SEARCH_NAME, 'avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct',
      ]) {
        expect(turn1Names).toContain(eagerName)
      }

      // Deferred preset and Avenlo tools contribute 0 schema bytes on Turn 1.
      const shellTool = process.platform === 'win32' ? 'pwsh' : 'bash'
      for (const deferredName of [
        shellTool, 'todo_write', 'ask_user_question', 'exit_plan_mode',
        'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete',
        'create_goal', 'get_goal', 'update_goal',
        'workflow', 'subagent_fork', 'send_message', 'interrupt_agent', 'list_agents',
        'present', 'web_fetch', 'web_search', 'job_output', 'job_list', 'job_kill',
        'skill', 'working_directory',
        'avenlo_memory_draft', 'avenlo_memory_forget', 'avenlo_memory_index',
        'avenlo_kb_search', 'avenlo_kb_read', 'avenlo_kb_outline',
        'avenlo_graph_patch', 'avenlo_explain_widget', 'avenlo_readonly_ptc', 'avenlo_companion_mood', 'avenlo_pet_action',
      ]) {
        expect(turn1Names).not.toContain(deferredName)
      }

      // Verify KV-cache stability of rendered systemPrompt across dynamic promotion
      // for Avenlo, interaction, memory, and schedule tools before activating pwsh/web_fetch.
      const beforeAssembly = await deferredRuntime.ctx.systemPrompt.assemble({ scope: agent, agent })
      const beforePrompt = renderPrompt(beforeAssembly)

      for (const [query, category, expectedName] of [
        ['提问 用户确认', 'general', 'ask_user_question'],
        ['待办 清单', 'general', 'todo_write'],
        ['忘记 删除记忆', 'memory', 'avenlo_memory_forget'],
        ['定时提醒', 'schedule', 'schedule_create'],
        ['画图', 'graph', 'avenlo_graph_patch'],
        ['滑块 实验台', 'explain', 'avenlo_explain_widget'],
        ['心情', 'companion', 'avenlo_companion_mood'],
        ['桌宠动作', 'pet', 'avenlo_pet_action'],
        ['读取文档', 'knowledge', 'avenlo_kb_read'],
      ] as const) {
        const res = await deferredRuntime.ctx.tools.execute({
          callId: ToolCallId(`search-${presetName}-${expectedName}`),
          name: AVENLO_TOOLS_SEARCH_NAME,
          arguments: { query, category },
          agent,
          signal: new AbortController().signal,
        })
        expect(res.isError).toBe(false)
        expect(deferredRuntime.ctx.tools.schemas(agent).map(s => s.name)).toContain(expectedName)
      }

      const afterAssembly = await deferredRuntime.ctx.systemPrompt.assemble({ scope: agent, agent })
      expect(renderPrompt(afterAssembly)).toBe(beforePrompt)

      // Inherited pwsh/bash and web_fetch activate cleanly in 1 hop as well.
      for (const [query, category, expectedName] of [
        ['命令行 终端', 'general', shellTool],
        ['抓取网页', 'web', 'web_fetch'],
      ] as const) {
        const res = await deferredRuntime.ctx.tools.execute({
          callId: ToolCallId(`search-${presetName}-${expectedName}`),
          name: AVENLO_TOOLS_SEARCH_NAME,
          arguments: { query, category },
          agent,
          signal: new AbortController().signal,
        })
        expect(res.isError).toBe(false)
        expect(deferredRuntime.ctx.tools.schemas(agent).map(s => s.name)).toContain(expectedName)
      }

      // Subagent keeps full preset inherited toolset intact without avenlo_tools_search.
      const childHandle = await deferredRuntime.ctx.agents.create({
        sessionId: SessionId(`child-${presetName}`),
        parentAgent: agent,
        agentOptions: { provider: 'mock', model: 'mock' },
        meta: { cwd: deferredRuntime.repoRoot, parentSession: agent.session.id, origin: 'subagent' },
        setup: (childCtx) => { deferredRuntime.ctx.agentPresets.composeFrom(childCtx, agent.ctx) },
      })
      const childNames = deferredRuntime.ctx.tools.schemas(childHandle.agent).map(s => s.name)
      expect(childNames).toContain('schedule_create')
      expect(childNames).toContain('web_fetch')
      expect(childNames).not.toContain(AVENLO_TOOLS_SEARCH_NAME)
      await childHandle.dispose()

      await defHandle.dispose()
    }
  }, 20_000)

  it('keeps pwsh/bash visible on Turn 1 in real booted minimal preset and reconciles standard <-> minimal recompose transitions', async () => {
    const deferredRuntime = await bootRealPresetRuntime(cleanups, { enabled: true })
    const shellTool = process.platform === 'win32' ? 'pwsh' : 'bash'
    const service = deferredRuntime.ctx.get('avenloToolDeferral')
    expect(service).toBeInstanceOf(AvenloToolDeferralService)
    if (!(service instanceof AvenloToolDeferralService)) {
      throw new Error('expected AvenloToolDeferralService')
    }

    // 1. Fresh booted minimal preset keeps shellTool visible on Turn 1 while deferring Avenlo tools & read_image.
    const minHandle = await deferredRuntime.ctx.agents.create({
      sessionId: SessionId('deferred-minimal-turn1'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: deferredRuntime.repoRoot },
      setup: async (agentCtx) => { await deferredRuntime.ctx.agentPresets.mount(agentCtx, 'minimal') },
    })
    const minNames = deferredRuntime.ctx.tools.schemas(minHandle.agent).map(s => s.name)
    expect(minNames).toContain(shellTool)
    expect(minNames).toContain(AVENLO_TOOLS_SEARCH_NAME)
    expect(minNames).toContain('avenlo_memory_search')
    expect(minNames).not.toContain('read')
    expect(minNames).not.toContain('edit')
    expect(minNames).not.toContain('write')
    expect(minNames).not.toContain('glob')
    expect(minNames).not.toContain('grep')
    expect(minNames).not.toContain('read_image')
    expect(minNames).not.toContain('avenlo_explain_widget')
    expect(minNames).not.toContain('avenlo_graph_patch')

    const searchRes = await deferredRuntime.ctx.tools.execute({
      callId: ToolCallId('minimal-search-graph'),
      name: AVENLO_TOOLS_SEARCH_NAME,
      arguments: { query: '画图', category: 'graph' },
      agent: minHandle.agent,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)
    expect(deferredRuntime.ctx.tools.schemas(minHandle.agent).map(s => s.name)).toContain('avenlo_graph_patch')
    await minHandle.dispose()

    // 2. Live preset switch standard -> minimal -> standard reconciles adaptive shell & prunes stale entries.
    const switchHandle = await deferredRuntime.ctx.agents.create({
      sessionId: SessionId('switch-standard-minimal-standard'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { cwd: deferredRuntime.repoRoot },
      setup: async (agentCtx) => { await deferredRuntime.ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    const switchAgent = switchHandle.agent
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).toContain('read')
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).toContain('edit')
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).not.toContain(shellTool)
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).not.toContain('schedule_create')

    await deferredRuntime.ctx.agentPresets.recompose(switchAgent.ctx, 'minimal')
    const afterMinimalNames = deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)
    expect(afterMinimalNames).toContain(shellTool)
    expect(afterMinimalNames).not.toContain('read')
    expect(afterMinimalNames).not.toContain('edit')
    const deferredInMinimal = service.listDeferredTools(switchAgent).map(t => t.name)
    expect(deferredInMinimal).not.toContain(shellTool)
    expect(deferredInMinimal).not.toContain('schedule_create')
    expect(deferredInMinimal).not.toContain('web_fetch')
    expect(deferredInMinimal).toContain('avenlo_explain_widget')

    await deferredRuntime.ctx.agentPresets.recompose(switchAgent.ctx, 'standard')
    const afterStandardNames = deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)
    expect(afterStandardNames).toContain('read')
    expect(afterStandardNames).toContain('edit')
    expect(afterStandardNames).not.toContain(shellTool)
    expect(afterStandardNames).not.toContain('schedule_create')
    const deferredInStandard = service.listDeferredTools(switchAgent).map(t => t.name)
    expect(deferredInStandard).toContain(shellTool)
    expect(deferredInStandard).toContain('schedule_create')
    expect(deferredInStandard).toContain('web_fetch')

    // Activating shellTool via avenlo_tools_search persists across standard -> minimal -> standard.
    const activateShell = await deferredRuntime.ctx.tools.execute({
      callId: ToolCallId('switch-activate-shell'),
      name: AVENLO_TOOLS_SEARCH_NAME,
      arguments: { query: '命令行 终端', category: 'general' },
      agent: switchAgent,
      signal: new AbortController().signal,
    })
    expect(activateShell.isError).toBe(false)
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).toContain(shellTool)

    await deferredRuntime.ctx.agentPresets.recompose(switchAgent.ctx, 'minimal')
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).toContain(shellTool)

    await deferredRuntime.ctx.agentPresets.recompose(switchAgent.ctx, 'standard')
    expect(deferredRuntime.ctx.tools.schemas(switchAgent).map(s => s.name)).toContain(shellTool)

    await switchHandle.dispose()
  }, 20_000)

  it('preserves Turn 1 -> Turn 2 KV-cache prefix stability across all 5 presets (standard, super-agent, ptc, cordis, minimal)', async () => {
    const runtime = await bootRealPresetRuntime(cleanups, { enabled: true })

    // 1. On routes without toolUpdate (e.g. aliyun-bailian), all 5 presets keep Turn 1 -> Turn 2
    // tool declarations and system prompt prefix stable without startsSeries KV-cache busting.
    for (const presetName of ['standard', 'super-agent', 'ptc', 'cordis', 'minimal'] as const) {
      const startIndex = runtime.bailianAdapter.requests.length
      const handle = await runtime.ctx.agents.create({
        sessionId: SessionId(`kv-bailian-${presetName}`),
        agentOptions: { provider: 'aliyun-bailian', model: 'qwen-plus' },
        meta: { cwd: runtime.repoRoot },
        setup: async (agentCtx) => { await runtime.ctx.agentPresets.mount(agentCtx, presetName) },
      })
      const agent = handle.agent
      expect(agent.session.seq).toBe(0)

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: '你好' }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: '帮我画个流程图理清一下模块关系' }],
        source: { kind: 'user' },
      }))
      await agent.whenIdle()

      const requests = runtime.bailianAdapter.requests.slice(startIndex)
      expect(requests).toHaveLength(2)
      const [turn1Req, turn2Req] = requests
      expect(turn2Req?.system).toBe(turn1Req?.system)
      expect(turn2Req?.tools?.map(t => t.name)).toEqual(turn1Req?.tools?.map(t => t.name))

      const headers = agent.session.snapshotEvents().filter(e => e.type === 'request/header')
      expect(headers).toHaveLength(1)
      expect(headers[0]?.data.startsSeries).toBeUndefined()

      const deferralEvents = agent.session.snapshotEvents().filter(e => (e.type as string) === 'avenlo/tool-deferral')
      expect(deferralEvents.length).toBeGreaterThanOrEqual(1)

      await handle.dispose()
    }

    // 2. On routes WITH toolUpdate ('addition-only'), ptc still preserves tools:sdk prompt prefix on Turn 2,
    // while native presets promote monotonically without startsSeries.
    const ptcStart = runtime.deepseekAdapter.requests.length
    const ptcHandle = await runtime.ctx.agents.create({
      sessionId: SessionId('kv-deepseek-ptc'),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: runtime.repoRoot },
      setup: async (agentCtx) => { await runtime.ctx.agentPresets.mount(agentCtx, 'ptc') },
    })
    ptcHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }))
    await ptcHandle.agent.whenIdle()
    ptcHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我画个流程图理清一下模块关系' }],
      source: { kind: 'user' },
    }))
    await ptcHandle.agent.whenIdle()
    const ptcReqs = runtime.deepseekAdapter.requests.slice(ptcStart)
    expect(ptcReqs).toHaveLength(2)
    expect(ptcReqs[1]?.system).toBe(ptcReqs[0]?.system)
    expect(ptcHandle.agent.session.snapshotEvents().filter(e => e.type === 'request/header')).toHaveLength(1)
    await ptcHandle.dispose()

    const stdStart = runtime.deepseekAdapter.requests.length
    const stdHandle = await runtime.ctx.agents.create({
      sessionId: SessionId('kv-deepseek-standard'),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: runtime.repoRoot },
      setup: async (agentCtx) => { await runtime.ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    stdHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你好' }],
      source: { kind: 'user' },
    }))
    await stdHandle.agent.whenIdle()
    stdHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我画个流程图理清一下模块关系' }],
      source: { kind: 'user' },
    }))
    await stdHandle.agent.whenIdle()
    const stdReqs = runtime.deepseekAdapter.requests.slice(stdStart)
    expect(stdReqs).toHaveLength(2)
    expect(stdReqs[1]?.system).toBe(stdReqs[0]?.system)
    const stdHeaders = stdHandle.agent.session.snapshotEvents().filter(e => e.type === 'request/header')
    expect(stdHeaders.every(h => h.data.startsSeries !== true)).toBe(true)
    await stdHandle.dispose()
  }, 30_000)

  it('keeps Turn 1 -> Turn 4 KV-cache prefix monotonic (never demotes Turn-1 prewarmed tools) on qwen-plus (undefined) and deepseek-flash (addition-only)', async () => {
    const runtime = await bootRealPresetRuntime(cleanups, { enabled: true, prewarmTtlTurns: 2 })

    for (const [provider, model, adapter] of [
      ['aliyun-bailian', 'qwen-plus', runtime.bailianAdapter],
      ['deepseek-official', 'deepseek-flash', runtime.deepseekAdapter],
    ] as const) {
      const startIndex = adapter.requests.length
      const handle = await runtime.ctx.agents.create({
        sessionId: SessionId(`kv-turn4-${model}`),
        agentOptions: { provider, model },
        meta: { cwd: runtime.repoRoot },
        setup: async (agentCtx) => { await runtime.ctx.agentPresets.mount(agentCtx, 'standard') },
      })
      const agent = handle.agent

      for (const prompt of ['帮我画个流程图理清一下模块关系', '继续分析一下细节', '再整理一下模块边界', '给出最终结论']) {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }))
        await agent.whenIdle()
      }

      const requests = adapter.requests.slice(startIndex)
      expect(requests).toHaveLength(4)
      const turn1Tools = requests[0]?.tools?.map(t => t.name) ?? []
      expect(turn1Tools).toContain('avenlo_graph_write')
      for (const req of requests.slice(1)) {
        expect(req.system).toBe(requests[0]?.system)
        expect(req.tools?.map(t => t.name)).toEqual(turn1Tools)
      }
      const headers = agent.session.snapshotEvents().filter(e => e.type === 'request/header')
      expect(headers).toHaveLength(1)
      expect(headers[0]?.data.startsSeries).toBeUndefined()
      await handle.dispose()
    }
  }, 30_000)

  it('preserves all 5 Skydive tools across multi-turn Skydive -> turn/end -> Skydive -> ordinary -> Skydive with deferral mounted', async () => {
    const runtime = await bootRealPresetRuntime(cleanups, { enabled: true }, { enableObservationControl: true })
    let activeMessageId: string | undefined
    runtime.ctx.provide('avenloVoicePresence', {
      currentSkydiveInstruction: (_sessionId: string, messageId: string) => (
        messageId === activeMessageId ? '打开我的谷歌浏览器' : undefined
      ),
    } as never)

    const startIndex = runtime.deepseekAdapter.requests.length
    const handle = await runtime.ctx.agents.create({
      sessionId: SessionId('skydive-multi-turn-deferral'),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: runtime.repoRoot },
      setup: async (agentCtx) => { await runtime.ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    const agent = handle.agent
    const expectedSkydiveTools = [
      'avenlo_observe_act',
      'avenlo_observe_clear',
      'avenlo_observe_screen',
      'avenlo_observe_windows',
      'avenlo_observe_zoom',
    ]

    const sendSkydiveTurn = async (text: string) => {
      const msg = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'avenlo-voice', skydive: true } as never,
      })
      activeMessageId = String(msg.id)
      agent.followup(msg)
      await agent.whenIdle()
    }

    // Turn 1: Skydive voice turn
    await sendSkydiveTurn('来。')
    // Turn 2: Second Skydive voice turn (previously lost act/screen/zoom/clear on Turn 1 turn/end reentrant append!)
    await sendSkydiveTurn('打开我的谷歌浏览器')
    // Turn 3: Ordinary non-Skydive turn
    activeMessageId = undefined
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '刚才聊到哪了' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    // Turn 4: Return to Skydive voice turn
    await sendSkydiveTurn('点一下地址栏')

    const requests = runtime.deepseekAdapter.requests.slice(startIndex)
    expect(requests).toHaveLength(4)

    for (const idx of [0, 1, 3] as const) {
      const toolNames = (requests[idx]?.tools?.map(t => t.name) ?? []).sort()
      expect(toolNames, `Skydive turn #${String(idx + 1)} tools`).toEqual(expectedSkydiveTools)
      const sysText = JSON.stringify(requests[idx]?.messages.filter(m => m.role === 'system').at(-1)?.content ?? [])
      expect(sysText, `Skydive turn #${String(idx + 1)} prompt`).toContain('Skydive 桌面专用模式')
      expect(sysText, `Skydive turn #${String(idx + 1)} prompt`).not.toContain('当前前台控制不可用')
    }

    // Ordinary Turn 3 must restore normal eager tools and keep all observation tools in the deferred catalog.
    const turn3Tools = requests[2]?.tools?.map(t => t.name) ?? []
    expect(turn3Tools).toContain('read')
    expect(turn3Tools).toContain(AVENLO_TOOLS_SEARCH_NAME)
    expect(turn3Tools).not.toContain('avenlo_observe_act')

    const deferral = runtime.ctx.get('avenloToolDeferral') as AvenloToolDeferralService
    const deferredNamesAfter = deferral.listDeferredTools(agent).map(t => t.name)
    for (const obsTool of expectedSkydiveTools) {
      expect(deferredNamesAfter).toContain(obsTool)
    }

    await handle.dispose()
  }, 30_000)
})
