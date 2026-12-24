/**
 * Poteto v2 All-Tools Schema, Deferral & PTC regression suite covering:
 * - P0-1: `avenlo_voice_hangup` excluded from `avenlo_readonly_ptc`, eager + Skydive-pinned under deferral, bilingual catalog
 * - P1-3: `formatActivatedParameterSummary` preserves all 37 `avenlo_observe_act` params & all 20 `avenlo_memory_remember` params
 * - P1-5: `avenlo_kb_read` in `ragflow` mode marks `document_id` and `chunk_id` required while keeping camelCase compatibility
 * - P1-6: `avenlo_readonly_ptc` gated on `supportsStrictReadOnlyProcess === true` (unmounted on non-strict/Windows runtimes)
 * - P2-8: `companion` tools throw `ToolArgsError` (`INVALID_ARGS`) on invalid arg validation so schema repair hints attach
 * - P2-9: consistent camelCase aliases in `graph` (`expectedHash`, `nodeId`)
 *         and `pet` (`appearanceRevision`, `targetStageId`, `eventId`, `expectedRevision`)
 * - P2-10: `avenlo_memory_propose` parameter description matches 4096-byte runtime limit
 * - P2-11: `avenlo_readonly_ptc` enriches `TOOL_ARGS_INVALID` and `JSON_SCHEMA_INVALID` nested errors matching `tool-deferral.ts`
 */

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, HarnessError, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TestSessionQueryEngine } from '../../../session-query/session-query/tests/test-service.ts'
import { closeAllCompanionCoreDbs } from '../../companion/src/core-db-client.ts'
import { CompanionGenerationBridge } from '../../companion/src/generation.ts'
import { CompanionStore } from '../../companion/src/store.ts'
import { registerCompanionTools } from '../../companion/src/tools.ts'
import { registerGraphTools, GRAPH_PATCH_TOOL, GRAPH_READ_MATERIAL_TOOL } from '../../graph/src/tools.ts'
import type { WorkspaceKnowledgeAccess, WorkspaceKnowledgeAccessManager } from '../../knowledge/src/access.ts'
import { registerKnowledgeTools } from '../../knowledge/src/tools.ts'
import { registerSubagentMemoryProposeTool } from '../../memory/src/subagent-bridge.ts'
import { closeAllPetCoreDbs } from '../../pet/src/core-db-client.ts'
import { PetStore } from '../../pet/src/store.ts'
import { TodoStore } from '../../pet/src/todo-store.ts'
import { registerPetTools } from '../../pet/src/tools.ts'
import type { PetId } from '../../pet/src/types.ts'
import { registerVoiceHangupTool, VOICE_HANGUP_TOOL_NAME } from '../../voice/src/hangup-tool.ts'
import * as explainPlugin from '../src/index.ts'
import type { ReadonlyPtcRunRequest, ReadonlyPtcRunResult, ReadonlyPtcRunSpec } from '../src/index.ts'
import {
  DEFAULT_EAGER_AVENLO_TOOLS,
  SKYDIVE_MODE_REQUIRED_TOOLS,
  mergeSearchKeywords,
} from '../src/tool-deferral-catalog.ts'
import {
  formatActivatedParameterSummary,
  measureToolDeferralSavings,
  searchDeferredTools,
  summarizeToolParameters,
} from '../src/tool-deferral-search.ts'
import AvenloToolDeferralService from '../src/tool-deferral.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FakePtcRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess: boolean | undefined
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }

  constructor(
    ctx: Context,
    private readonly handler: (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>,
    supportsStrictReadOnlyProcess: boolean | undefined,
  ) {
    super(ctx, 'ptcRuntime')
    this.supportsStrictReadOnlyProcess = supportsStrictReadOnlyProcess
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  async run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    return await this.handler(spec)
  }
}

const okOutput = {
  schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
  render: (_args: object, value: { ok: boolean }) => [{ type: 'text' as const, text: String(value.ok) }],
} as const

describe('Poteto v2 all-tools schema, deferral & PTC audit regressions', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    closeAllPetCoreDbs()
    closeAllCompanionCoreDbs()
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    closeAllPetCoreDbs()
    closeAllCompanionCoreDbs()
  })

  it('P0-1: excludes avenlo_voice_hangup from readonly PTC, keeps it eager/Skydive-pinned under deferral, and indexes bilingual synonyms', async () => {
    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
    expect(DEFAULT_EAGER_AVENLO_TOOLS.has(VOICE_HANGUP_TOOL_NAME)).toBe(true)
    expect(SKYDIVE_MODE_REQUIRED_TOOLS).toContain(VOICE_HANGUP_TOOL_NAME)

    const mergedKeywords = mergeSearchKeywords(VOICE_HANGUP_TOOL_NAME)
    expect(mergedKeywords).toEqual(expect.arrayContaining(['hangup', '挂断', '挂电话', '结束通话']))
    const catalogHits = searchDeferredTools([{
      name: VOICE_HANGUP_TOOL_NAME,
      category: 'general',
      description: '挂断并结束当前正在进行的语音通话。',
      keywords: mergedKeywords,
      parametersSummary: '(reason?: string, immediate?: boolean)',
      activated: false,
    }], '挂电话')
    expect(catalogHits[0]?.name).toBe(VOICE_HANGUP_TOOL_NAME)
    const enHits = searchDeferredTools([{
      name: VOICE_HANGUP_TOOL_NAME,
      category: 'general',
      description: '挂断并结束当前正在进行的语音通话。',
      keywords: mergedKeywords,
      parametersSummary: '(reason?: string, immediate?: boolean)',
      activated: false,
    }], 'end call')
    expect(enHits[0]?.name).toBe(VOICE_HANGUP_TOOL_NAME)

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AvenloToolDeferralService)

    const agent = await loop.create(SessionId('p0-1-voice-hangup'), { provider: 'mock', model: 'mock' })
    const deferral = ctx.get('avenloToolDeferral')!
    // Mount one deferred tool so deferral/search machinery is fully active.
    const disposeOther = deferral.registerAgentTool(agent, defineTool({
      name: 'avenlo_graph_read',
      description: 'Read graph',
      planAccess: 'read',
      parameters: {},
      output: okOutput,
      execute: () => Promise.resolve({ ok: true }),
    }))
    cleanups.push(disposeOther)

    // Register avenlo_voice_hangup during an active call -> immediately visible (NOT deferred), excluded from readonly PTC.
    const disposeHangup = registerVoiceHangupTool({
      agent,
      isCallActive: () => true,
      requestHangup: () => {},
    })
    cleanups.push(disposeHangup)

    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain(VOICE_HANGUP_TOOL_NAME)
    expect(explainPlugin.collectReadonlyTools(agent.ctx.tools, agent).map(t => t.name)).not.toContain(VOICE_HANGUP_TOOL_NAME)

    // Reconcile under an active Skydive turn: hangup stays visible.
    const skydiveTurns = new Set<string>([agent.session.id])
    ctx.reflect.provide('avenloSkydiveTurns', { has: (id: string) => skydiveTurns.has(id) })
    ctx.emit('tools/change')
    expect(ctx.tools.schemas(agent).map(s => s.name)).toContain(VOICE_HANGUP_TOOL_NAME)

    disposeHangup()
    expect(ctx.tools.schemas(agent).map(s => s.name)).not.toContain(VOICE_HANGUP_TOOL_NAME)
  })

  it('P1-3: preserves all 37 avenlo_observe_act parameters and all 20 avenlo_memory_remember parameters in formatActivatedParameterSummary', () => {
    const observeActParams = [
      'action', 'dryRun', 'mouseSpeed', 'return_screenshot', 'inter_key_ms', 'stop_on_no_change',
      'target', 'element_id', 'element_token', 'snapshot_id', 'from_zoom', 'zoom_id', 'delivery_mode',
      'x', 'y', 'to_x', 'annotation_shape', 'annotation_accent', 'annotation_step', 'annotation_note',
      'from_x', 'from_y', 'to_y', 'coordinate_space', 'button', 'delta_x', 'delta_y', 'text',
      'key', 'keys', 'url', 'duration_ms', 'automation_id', 'name', 'control_type', 'pattern', 'steps',
    ] as const
    expect(observeActParams).toHaveLength(37)

    const observeActSchema = {
      type: 'object',
      required: ['action'],
      properties: Object.fromEntries(observeActParams.map(key => [
        key,
        key === 'action'
          ? { type: 'string', enum: ['click', 'double_click', 'type_text', 'press_key', 'hotkey', 'batch'], description: '桌面控制动作类型（invoke_element / set_value 通过 UIA 直达控件，batch 顺序执行 1–6 步原子动作）。' }
          : key === 'pattern'
            ? { type: 'string', enum: ['invoke', 'toggle', 'select', 'expand'], description: 'invoke_element 动作显式指定的 UIA 交互 Pattern。' }
            : key === 'keys' || key === 'steps'
              ? { type: 'array', description: `参数 ${key} 的详细说明，用于桌面批量控制或组合键输入场景。` }
              : { type: 'string', description: `参数 ${key} 的详细说明，用于桌面控制动作定位、坐标变换或键盘输入。` },
      ])),
    }

    const activatedObserve = formatActivatedParameterSummary(observeActSchema)
    for (const key of observeActParams) {
      expect(activatedObserve, `missing activated param "${key}"`).toContain(key)
    }
    // Non-activated compact summary stays bounded at 24 entries + ellipsis.
    const compactObserve = summarizeToolParameters(observeActSchema)
    expect(compactObserve).toContain('...')

    const memoryRememberParams = [
      'category', 'text', 'detail', 'nature', 'scope', 'expires_at', 'replaces', 'merge',
      'derived_from', 'source_seq', 'domain', 'kind', 'topic', 'mastery',
      'tags', 'globs', 'artifact_ref', 'quote', 'evidence', 'evolution_intent',
    ] as const
    expect(memoryRememberParams).toHaveLength(20)

    const memoryRememberSchema = {
      type: 'object',
      required: ['category', 'text', 'detail', 'nature'],
      properties: Object.fromEntries(memoryRememberParams.map(key => [
        key,
        key === 'evolution_intent'
          ? { type: 'string', enum: ['change', 'correct'], description: '可选演化意图：change（事实状态变迁，默认）或 correct（纠正错误记忆）。' }
          : { type: 'string', description: `长期记忆字段 ${key} 的规范约束与来源说明，避免写入未确认推测或冗余正文。` },
      ])),
    }

    const activatedMemory = formatActivatedParameterSummary(memoryRememberSchema)
    for (const key of memoryRememberParams) {
      expect(activatedMemory, `missing memory param "${key}"`).toContain(key)
    }
    expect(activatedMemory).toContain('"change"|"correct"')
    expect(activatedMemory).toContain('可选演化意图')
  })

  it('P1-5: marks document_id and chunk_id required on avenlo_kb_read in ragflow mode while preserving camelCase compatibility', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'avenlo-kb-p1-5-'))
    cleanups.push(() => rm(workspaceDir, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('p1-5-ragflow'), { provider: 'mock', model: 'mock' }, { cwd: workspaceDir })

    const readCitation = vi.fn<NonNullable<WorkspaceKnowledgeAccess['readCitation']>>(async source => ({
      path: 'manual.pdf',
      format: 'pdf',
      content: `Verified chunk ${source.documentId}/${source.chunkId}`,
      page: 2,
      source,
    }))
    const fakeStore = {
      status: async () => ({
        workspaceRoot: workspaceDir,
        indexedFileCount: 1,
        totalChunks: 1,
        ocrRequiredFiles: [],
        errorFiles: [],
        lastSyncedAt: null,
      }),
      sync: async () => ({ added: [], updated: [], removed: [], skipped: 0, ocrRequired: [], errors: [] }),
      search: async () => ({ query: '', hits: [], total: 0 }),
      files: async () => ({ total: 0, offset: 0, items: [] }),
      readCitation,
    } as never
    const fakeManager: WorkspaceKnowledgeAccessManager = {
      forCanonicalWorkspace: () => fakeStore,
    }

    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const dispose = registerKnowledgeTools(agent, fakeManager, lifetime.signal, true)
    cleanups.push(dispose)

    const schema = agent.ctx.tools.get('avenlo_kb_read', agent)?.parameters as { required?: string[] } | undefined
    expect(schema?.required).toEqual(expect.arrayContaining(['path', 'document_id', 'chunk_id']))

    // Missing document_id / chunk_id rejected via schema with INVALID_ARGS.
    const missingRes = await ctx.tools.execute({
      name: 'avenlo_kb_read',
      callId: ToolCallId('kb-ragflow-missing'),
      arguments: { path: 'manual.pdf' },
      agent,
      signal: new AbortController().signal,
    })
    expect(missingRes.isError).toBe(true)
    expect(missingRes.isError && missingRes.error.info?.code).toBe('INVALID_ARGS')

    // camelCase aliases still work seamlessly in ragflow mode.
    const camelRes = await ctx.tools.execute({
      name: 'avenlo_kb_read',
      callId: ToolCallId('kb-ragflow-camel'),
      arguments: { path: 'manual.pdf', documentId: 'doc-42', chunkId: 'chunk-7' },
      agent,
      signal: new AbortController().signal,
    })
    expect(camelRes.isError, JSON.stringify(camelRes)).toBe(false)
    expect(readCitation).toHaveBeenCalledWith(
      { provider: 'ragflow', documentId: 'doc-42', chunkId: 'chunk-7' },
      expect.any(AbortSignal),
      expect.any(Function),
    )

    // Conflicting snake_case + camelCase rejected with INVALID_ARGS.
    const dualRes = await ctx.tools.execute({
      name: 'avenlo_kb_read',
      callId: ToolCallId('kb-ragflow-dual'),
      arguments: { path: 'manual.pdf', document_id: 'doc-42', documentId: 'doc-42', chunk_id: 'chunk-7' },
      agent,
      signal: new AbortController().signal,
    })
    expect(dualRes.isError).toBe(true)
    expect(dualRes.isError && dualRes.error.info?.code).toBe('INVALID_ARGS')
  })

  it('P1-6: does not register avenlo_readonly_ptc when ptcRuntime lacks supportsStrictReadOnlyProcess', async () => {
    for (const strictFlag of [false, undefined] as const) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      ctx.llm.registerAdapter(['mock'], new MockAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)
      await ctx.plugin(AvenloToolDeferralService)
      await ctx.plugin({
        name: 'non-strict-ptc',
        apply(pluginCtx: Context) {
          new FakePtcRuntime(pluginCtx, async () => ({ logs: [], value: { ok: true } }), strictFlag)
        },
      })
      await ctx.plugin(explainPlugin)

      const agent = await loop.create(SessionId(`p1-6-nonstrict-${String(strictFlag)}`), { provider: 'mock', model: 'mock' })
      const deferral = ctx.get('avenloToolDeferral') as AvenloToolDeferralService
      expect(agent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, agent)).toBeUndefined()
      expect(deferral.listDeferredTools(agent).map(t => t.name)).not.toContain(explainPlugin.READONLY_PTC_TOOL_NAME)
    }
  })

  it('P2-8: companion tools throw ToolArgsError (INVALID_ARGS) and receive schema repair hints under deferral', async () => {
    const root = await mkdtemp(join(tmpdir(), 'avenlo-companion-p2-8-'))
    cleanups.push(() => {
      closeAllPetCoreDbs()
      closeAllCompanionCoreDbs()
      return rm(root, { recursive: true, force: true })
    })
    const dbPath = join(root, 'avenlo-core.sqlite')
    const store = await CompanionStore.open(dbPath)
    cleanups.push(() => { store.dispose() })
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(AvenloToolDeferralService, {
      eagerTools: ['avenlo_companion_profile_set', 'avenlo_companion_growth', 'avenlo_companion_todo'],
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('p2-8-companion'), { provider: 'mock', model: 'mock' })
    await store.attachSession(agent.session.id)
    const todos = new TodoStore(dbPath)
    cleanups.push(() => { todos.dispose() })
    ctx.reflect.provide('avenloPetTodos', todos)

    const lifetime = new AbortController()
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    cleanups.push(() => {
      lifetime.abort()
      bridge.dispose()
    })
    registerCompanionTools(agent.ctx, agent, store, () => {}, lifetime.signal, bridge)

    const callTool = (name: string, args: Record<string, unknown>, callId: string) => ctx.tools.execute({
      name,
      callId: ToolCallId(callId),
      arguments: args,
      agent,
      signal: new AbortController().signal,
    })

    // 1. avenlo_companion_profile_set with empty patch -> INVALID_ARGS; unknown key -> INVALID_ARGS + schema repair guidance.
    const emptyProfile = await callTool('avenlo_companion_profile_set', {}, 'p2-8-empty-profile')
    expect(emptyProfile.isError).toBe(true)
    expect(emptyProfile.isError && emptyProfile.error.info?.code).toBe('INVALID_ARGS')

    const unknownProfile = await callTool('avenlo_companion_profile_set', { tone: 'playful' }, 'p2-8-unknown-profile')
    expect(unknownProfile.isError).toBe(true)
    expect(unknownProfile.isError && unknownProfile.error.info?.code).toBe('INVALID_ARGS')
    expect(unknownProfile.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')).toContain('Expected schema:')

    // 2. avenlo_companion_growth invalid arg paths -> INVALID_ARGS.
    agent.session.append('turn/start', { turn: 1 })
    const userMsgEv = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '以后回答我更简短直接一点' }],
      source: { kind: 'user', rpcId: 'rpc-p2-8' },
    }), { surfaceOp: 'append' })
    const runGrowthCase = async (id: string, args: Record<string, unknown>) => {
      agent.session.append('tool/call', {
        turn: 1,
        step: 1,
        callId: ToolCallId(id),
        name: 'avenlo_companion_growth',
        arguments: JSON.stringify(args),
      })
      const res = await callTool('avenlo_companion_growth', { ...args, source_seq: userMsgEv.seq }, id)
      expect(res.isError, id).toBe(true)
      expect(res.isError && res.error.info?.code, id).toBe('INVALID_ARGS')
    }
    await runGrowthCase('p2-8-growth-add-no-text', { action: 'add' })
    await runGrowthCase('p2-8-growth-add-evstatus', { action: 'add', text: '回答简短直接', evidence_status: 'grounded' })
    await runGrowthCase('p2-8-growth-edit-no-id', { action: 'edit', text: '回答简短直接' })

    // 3. avenlo_companion_todo invalid arg paths -> INVALID_ARGS.
    const todoCases: Array<[string, Record<string, unknown>]> = [
      ['list-extra', { action: 'list', text: 'extra' }],
      ['add-no-text', { action: 'add' }],
      ['update-empty-id', { action: 'update', id: '' }],
      ['update-no-ver', { action: 'update', id: 'todo-1', done: true }],
      ['update-mutex', { action: 'update', id: 'todo-1', expected_updated_at: 100, due_at: 200, clear_due: true }],
      ['update-no-change', { action: 'update', id: 'todo-1', expected_updated_at: 100 }],
      ['remove-extra', { action: 'remove', id: 'todo-1', expected_updated_at: 100, done: true }],
    ]
    for (const [label, args] of todoCases) {
      const res = await callTool('avenlo_companion_todo', args, `p2-8-todo-${label}`)
      expect(res.isError, label).toBe(true)
      expect(res.isError && res.error.info?.code, label).toBe('INVALID_ARGS')
    }

    const deferral = ctx.get('avenloToolDeferral')!
    const stats = deferral.getToolCallStats!(agent)
    expect(stats.byErrorKind.invalid_args).toBe(12)
  })

  it('P2-9: normalizes camelCase aliases consistently on graph patch/read_material and pet action/grow', async () => {
    // Part A: graph patch (expectedHash) & read_material (nodeId)
    const graphDir = await mkdtemp(join(tmpdir(), 'avenlo-graph-p2-9-'))
    cleanups.push(() => rm(graphDir, { recursive: true, force: true }))
    await mkdir(join(graphDir, '.avenlo', 'graphs'), { recursive: true })
    const graphPath = '.avenlo/graphs/alias.graph.json'
    const initialGraph = `${JSON.stringify({
      format: 'avenlo-graph',
      version: 1,
      nodes: [{ id: 'n1', label: 'Gateway', x: 0, y: 0, content: 'Gateway spec' }],
      edges: [],
    })}\n`
    await writeFile(join(graphDir, graphPath), initialGraph, 'utf8')
    const initialHash = createHash('sha256').update(initialGraph, 'utf8').digest('hex')

    const graphCtx = new Context()
    cleanups.push(() => graphCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(graphCtx, { systemPrompt: { includeHarnessIdentity: false } })
    graphCtx.llm.registerAdapter(['mock'], new MockAdapter())
    const graphLoop = await mountAgentLoopTestHarness(graphCtx)
    const graphAgent = await graphLoop.create(SessionId('p2-9-graph'), { provider: 'mock', model: 'mock' }, { cwd: graphDir })
    cleanups.push(registerGraphTools(graphAgent))

    const patchRes = await graphCtx.tools.execute({
      name: GRAPH_PATCH_TOOL,
      callId: ToolCallId('p2-9-graph-patch'),
      arguments: {
        path: graphPath,
        expectedHash: initialHash,
        ops: [{ op: 'update_node', id: 'n1', patch: { label: 'API Gateway' } }],
      },
      agent: graphAgent,
      signal: new AbortController().signal,
    })
    expect(patchRes.isError, JSON.stringify(patchRes)).toBe(false)

    const dualPatch = await graphCtx.tools.execute({
      name: GRAPH_PATCH_TOOL,
      callId: ToolCallId('p2-9-graph-patch-dual'),
      arguments: {
        path: graphPath,
        expected_hash: initialHash,
        expectedHash: initialHash,
        ops: [{ op: 'update_node', id: 'n1', patch: { label: 'Bad' } }],
      },
      agent: graphAgent,
      signal: new AbortController().signal,
    })
    expect(dualPatch.isError).toBe(true)
    expect(dualPatch.isError && dualPatch.error.info?.code).toBe('INVALID_ARGS')

    const matRes = await graphCtx.tools.execute({
      name: GRAPH_READ_MATERIAL_TOOL,
      callId: ToolCallId('p2-9-graph-mat'),
      arguments: { path: graphPath, nodeId: 'n1' },
      agent: graphAgent,
      signal: new AbortController().signal,
    })
    expect(matRes.isError, JSON.stringify(matRes)).toBe(false)
    expect(JSON.stringify(matRes.value)).toContain('Gateway spec')

    // Part B: pet action (appearanceRevision) & grow (targetStageId, eventId, expectedRevision)
    const petDir = await mkdtemp(join(tmpdir(), 'avenlo-pet-p2-9-'))
    cleanups.push(() => rm(petDir, { recursive: true, force: true }))
    const petCtx = new Context()
    cleanups.push(() => petCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(petCtx, { systemPrompt: { includeHarnessIdentity: false } })
    petCtx.llm.registerAdapter(['mock'], new MockAdapter())
    const petLoop = await mountAgentLoopTestHarness(petCtx)
    const petAgent = await petLoop.create(SessionId('p2-9-pet'), { provider: 'mock', model: 'mock' })
    const petStore = await PetStore.open(join(petDir, 'avenlo-core.sqlite'), { actionWaitMs: 120 })
    const petLifetime = new AbortController()
    cleanups.push(async () => {
      petLifetime.abort()
      await petStore.close()
    })
    await petAgent.ctx.inject(['tools'], (owner) => { registerPetTools(owner, petAgent, petStore, petLifetime.signal) })

    const sig = new AbortController().signal
    const manifest = JSON.stringify({
      id: 'fish',
      version: '1',
      actions: [
        { name: 'idle', file: 'idle.webm', role: 'idle' },
        { name: 'wave', file: 'wave.webm', role: 'action' },
      ],
    })
    const files = ['idle.webm', 'wave.webm'].map(p => ({ path: p, dataBase64: Buffer.from(p).toString('base64') }))
    const pending = await petStore.importAppearance(manifest, files, petStore.view().revision, sig)
    await petStore.confirmAppearance(pending.pendingAppearance!.requestId, true, '', sig)
    const staged = await petStore.configure({
      enabled: true,
      growth: {
        enabled: true,
        stages: [{ id: 'grown', label: '成长', appearanceId: 'fish', appearanceVersion: '1' }],
      },
    }, petStore.view().revision, sig)

    const growRes = await petCtx.tools.execute({
      name: 'avenlo_pet_grow',
      callId: ToolCallId('p2-9-pet-grow'),
      arguments: {
        petId: 'avenlo-pet',
        targetStageId: 'grown',
        eventId: 'evt-camel-1',
        expectedRevision: staged.revision,
      },
      agent: petAgent,
      signal: sig,
    })
    expect(growRes.isError, JSON.stringify(growRes)).toBe(false)
    expect(petStore.view().growth.currentStageId).toBe('grown')

    const legacyPetId = brandString<PetId>('avenlo-pet')
    petStore.rendererReadyFor(legacyPetId, null, petStore.view().renderer.generation)
    const unsub = petStore.subscribePet(legacyPetId, () => {
      const cmd = petStore.view().command
      if (cmd !== null && cmd.status === 'accepted') {
        petStore.reportFor(legacyPetId, { ...cmd, status: 'ended' })
      }
    })
    cleanups.push(unsub)

    const appRev = petStore.view().appearance!.revision
    const actionRes = await petCtx.tools.execute({
      name: 'avenlo_pet_action',
      callId: ToolCallId('p2-9-pet-action'),
      arguments: { petId: 'avenlo-pet', name: 'wave', appearanceRevision: appRev },
      agent: petAgent,
      signal: sig,
    })
    expect(actionRes.isError, JSON.stringify(actionRes)).toBe(false)

    const dualPetAction = await petCtx.tools.execute({
      name: 'avenlo_pet_action',
      callId: ToolCallId('p2-9-pet-action-dual'),
      arguments: { name: 'wave', appearance_revision: appRev, appearanceRevision: appRev },
      agent: petAgent,
      signal: sig,
    })
    expect(dualPetAction.isError).toBe(true)
    expect(dualPetAction.isError && dualPetAction.error.info?.code).toBe('INVALID_ARGS')
  })

  it('P2-10: documents 4096-byte limit on avenlo_memory_propose matching runtime validation', () => {
    const registered: Array<{ name: string; parameters?: Record<string, unknown> }> = []
    const fakeAgent = {
      session: { id: SessionId('p2-10-subagent'), header: { origin: 'subagent' } },
      ctx: {
        tools: {
          register: (def: { name: string; parameters?: Record<string, unknown> }) => {
            registered.push(def)
            return () => {}
          },
        },
      },
    } as never

    const lifetime = new AbortController()
    const dispose = registerSubagentMemoryProposeTool(
      fakeAgent,
      SessionId('p2-10-root'),
      {} as never,
      lifetime.signal,
    )
    cleanups.push(dispose)

    const propose = registered.find(t => t.name === 'avenlo_memory_propose')
    const textDesc = (propose?.parameters as { properties?: { text?: { description?: string } } } | undefined)
      ?.properties?.text?.description
    expect(textDesc).toContain('4096')
    expect(textDesc).not.toContain('2048')
  })

  it('P2-11: enriches TOOL_ARGS_INVALID and JSON_SCHEMA_INVALID nested errors in avenlo_readonly_ptc', async () => {
    for (const errCode of ['TOOL_ARGS_INVALID', 'JSON_SCHEMA_INVALID'] as const) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      ctx.llm.registerAdapter(['mock'], new MockAdapter())
      await ctx.plugin({
        name: `fake-ptc-${errCode}`,
        apply(pluginCtx: Context) {
          new FakePtcRuntime(pluginCtx, async (spec) => {
            const probe = spec.bindings.find(b => b.global === 'tools')?.functions['ro_custom_invalid']
            if (probe === undefined) throw new Error('missing ro_custom_invalid')
            await probe({ mode: 'FULL' })
            return { logs: [], value: { ok: true } }
          }, true)
        },
      })
      await ctx.plugin(explainPlugin)
      const loop = await mountAgentLoopTestHarness(ctx)
      const agent = await loop.create(SessionId(`p2-11-${errCode}`), { provider: 'mock', model: 'mock' })

      ctx.tools.register({
        name: 'ro_custom_invalid',
        description: 'Custom read-only tool throwing legacy invalid-args code.',
        planAccess: 'read',
        parameters: {
          type: 'object',
          required: ['mode'],
          properties: {
            mode: { type: 'string', enum: ['summary', 'full'] },
          },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
          render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
        },
        execute: async () => {
          throw new HarnessError('invalid mode value', errCode)
        },
      })

      const res = await ctx.tools.execute({
        name: explainPlugin.READONLY_PTC_TOOL_NAME,
        callId: ToolCallId(`p2-11-call-${errCode}`),
        arguments: { code: 'return await tools.ro_custom_invalid({ mode: "FULL" })' },
        agent,
        signal: new AbortController().signal,
      })
      expect(res.isError, errCode).toBe(true)
      const text = res.content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      expect(text, errCode).toContain('Argument repair hints:')
      expect(text, errCode).toContain('did you mean "full"')
    }
  })

  it('BRK-11: handles circular schemas in measureToolDeferralSavings, keeps flat type/required params, and prioritizes required params beyond index 64', () => {
    const circ: Record<string, unknown> = { type: 'object', properties: {} }
    ;(circ['properties'] as Record<string, unknown>)['self'] = circ
    expect(() => measureToolDeferralSavings([{ name: 'circ_tool', description: 'circular', parameters: circ }])).not.toThrow()

    const flatParams = {
      type: { type: 'string', required: true, description: 'item kind' },
      required: { type: 'boolean', required: true, description: 'is mandatory' },
      name: { type: 'string', required: true, description: 'item name' },
    }
    expect(summarizeToolParameters(flatParams)).toContain('type: string')
    expect(summarizeToolParameters(flatParams)).toContain('required: boolean')
    expect(formatActivatedParameterSummary(flatParams)).toContain('type (string, required)')
    expect(formatActivatedParameterSummary(flatParams)).toContain('required (boolean, required)')

    const manyParams: Record<string, { type: string; required: boolean; description: string }> = {}
    for (let i = 0; i < 66; i += 1) {
      manyParams[`p${String(i)}`] = { type: 'string', required: i === 65, description: `field ${String(i)}` }
    }
    expect(formatActivatedParameterSummary(manyParams)).toContain('p65')
  })

  it('handles BigInt, throwing getters, shared DAG byte parity, flat "properties" param, and non-object required params', () => {
    const bigintParams = { type: 'object', properties: { x: { type: 'integer', default: 123n, enum: [1n, 2n] } } }
    expect(measureToolDeferralSavings([{ name: 't_bigint', description: 'd', parameters: bigintParams }]).fullSchemaBytes).toBeGreaterThan(0)
    expect(summarizeToolParameters(bigintParams)).toBe('(x?: "1"|"2")')

    const circ: Record<string, unknown> = { a: 1 }
    circ['self'] = circ
    expect(summarizeToolParameters({ properties: { x: { type: 'object', enum: [circ] } } })).toContain('"[Circular]"')

    const badParams: Record<string, unknown> = {}
    Object.defineProperty(badParams, 'properties', { enumerable: true, get() { throw new Error('getter boom') } })
    expect(measureToolDeferralSavings([{ name: 't_getter', description: 'd', parameters: badParams }]).fullSchemaBytes).toBeGreaterThan(0)
    const badProp: Record<string, unknown> = { type: 'string' }
    Object.defineProperty(badProp, 'description', { enumerable: true, get() { throw new Error('desc boom') } })
    expect(formatActivatedParameterSummary({ properties: { x: badProp } })).toBe('x (string, optional)')

    const shared = { type: 'string', description: 'A'.repeat(200) }
    const dagTool = { name: 't_dag', description: 'd', parameters: { type: 'object', properties: { a: shared, b: shared } } }
    expect(measureToolDeferralSavings([dagTool]).fullSchemaBytes).toBe(Buffer.byteLength(JSON.stringify(dagTool), 'utf8'))

    const flatWithProps = {
      query: { type: 'string', required: true, description: 'search query' },
      target: { type: 'string', required: true, description: 'target id' },
      properties: { type: 'string', description: 'CSS property list' },
    }
    expect(summarizeToolParameters(flatWithProps)).toBe('(query: string, target: string, properties?: string)')
    expect(formatActivatedParameterSummary(flatWithProps)).toContain('query (string, required): search query')
    expect(formatActivatedParameterSummary(flatWithProps)).toContain('properties (string, optional): CSS property list')

    const nonObjProps: Record<string, unknown> = {}
    for (let i = 0; i < 64; i += 1) nonObjProps[`opt${String(i)}`] = { type: 'string' }
    nonObjProps['CRITICAL_NON_OBJ_REQ'] = 'string'
    expect(summarizeToolParameters({ properties: nonObjProps, required: ['CRITICAL_NON_OBJ_REQ'] })).toContain('CRITICAL_NON_OBJ_REQ')
    expect(formatActivatedParameterSummary({ properties: nonObjProps, required: ['CRITICAL_NON_OBJ_REQ'] })).toContain('CRITICAL_NON_OBJ_REQ')
  })
})
