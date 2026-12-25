import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import * as explainPlugin from '../src/index.ts'
import type {
  ReadonlyPtcRunRequest,
  ReadonlyPtcRunResult,
  ReadonlyPtcRunSpec,
  ReadonlyPtcToolOutput,
} from '../src/index.ts'

class MockAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

type MockRunHandler = (spec: ReadonlyPtcRunSpec) => Promise<ReadonlyPtcRunResult>

class FakePtcRuntime extends Service {
  readonly language = 'typescript'
  readonly sandboxMode = 'read-only'
  readonly supportsStrictReadOnlyProcess: boolean | undefined
  readonly timeout = { defaultMs: 30_000, maxMs: 120_000 }
  readonly requests: ReadonlyPtcRunRequest[] = []
  readonly specs: ReadonlyPtcRunSpec[] = []
  private readonly handler: MockRunHandler

  constructor(ctx: Context, handler: MockRunHandler, supportsStrictReadOnlyProcess: boolean | undefined) {
    super(ctx, 'ptcRuntime')
    this.handler = handler
    this.supportsStrictReadOnlyProcess = supportsStrictReadOnlyProcess
  }

  resolve(request: ReadonlyPtcRunRequest): ReadonlyPtcRunSpec {
    this.requests.push(request)
    return {
      ...request,
      cwd: request.cwd ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 30_000,
    }
  }

  async run(spec: ReadonlyPtcRunSpec): Promise<ReadonlyPtcRunResult> {
    this.specs.push(spec)
    return await this.handler(spec)
  }
}

function assertReadonlyPtcOutput(value: unknown): ReadonlyPtcToolOutput {
  if (typeof value !== 'object' || value === null) {
    throw new Error('expected ReadonlyPtcToolOutput object')
  }
  const ok: unknown = Reflect.get(value, 'ok')
  const toolCalls: unknown = Reflect.get(value, 'toolCalls')
  const availableTools: unknown = Reflect.get(value, 'availableTools')
  const output: unknown = Reflect.get(value, 'output')
  const truncated: unknown = Reflect.get(value, 'truncated')
  if (
    ok !== true
    || typeof toolCalls !== 'number'
    || !Array.isArray(availableTools)
    || typeof output !== 'string'
    || typeof truncated !== 'boolean'
  ) {
    throw new Error('unexpected ReadonlyPtcToolOutput shape')
  }
  return {
    ok: true,
    toolCalls,
    availableTools: availableTools.filter((item): item is string => typeof item === 'string'),
    output,
    truncated,
  }
}

class FakeSandboxPolicy extends Service {
  private readonly mode: 'read-only' | 'workspace-write'
  private readonly root: string

  constructor(ctx: Context, config: { mode: 'read-only' | 'workspace-write'; root: string }) {
    super(ctx, 'sandboxPolicy')
    this.mode = config.mode
    this.root = config.root
  }

  resolve(): { mode: 'read-only' | 'workspace-write'; workspaceRoot: string } {
    return { mode: this.mode, workspaceRoot: this.root }
  }
}

describe('avenlo_readonly_ptc', () => {
  let workspaceDir: string
  const cleanups: (() => Promise<void>)[] = []

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), 'avenlo-ro-ptc-'))
  })

  afterEach(async () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      await dispose()
    }
    await rm(workspaceDir, { recursive: true, force: true })
  })

  async function createHost(options?: {
    ptcHandler?: MockRunHandler
    sandboxMode?: 'read-only' | 'workspace-write'
    supportsStrictReadOnlyProcess?: boolean | undefined
    hasSupportsStrictReadOnlyProcess?: boolean
  }) {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)

    let runtime: FakePtcRuntime | undefined
    if (options?.sandboxMode !== undefined) {
      await ctx.plugin(FakeSandboxPolicy, { mode: options.sandboxMode, root: workspaceDir })
    }
    if (options?.ptcHandler !== undefined) {
      const handler = options.ptcHandler
      const strictSupport = options.hasSupportsStrictReadOnlyProcess === true
        ? options.supportsStrictReadOnlyProcess
        : (options.supportsStrictReadOnlyProcess ?? true)
      await ctx.plugin({
        name: 'fake-ptc-runtime',
        apply(pluginCtx: Context) {
          runtime = new FakePtcRuntime(pluginCtx, handler, strictSupport)
        },
      })
    }

    await ctx.plugin(explainPlugin)

    const createRoot = (id: string): Promise<Agent> =>
      loop.create(SessionId(id), { provider: 'mock', model: 'mock' }, { cwd: workspaceDir })
    return { ctx, loop, runtime, createRoot }
  }

  it('silently skips registration when ptcRuntime is not mounted', async () => {
    const host = await createHost()
    const rootAgent = await host.createRoot('ro-ptc-no-runtime')

    expect(rootAgent.ctx.tools.get(explainPlugin.EXPLAIN_TOOL_NAME, rootAgent)).toBeDefined()
    expect(rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent)).toBeUndefined()
  })

  it('filters bindings strictly to static planAccess === "read" tools and excludes self/workflow/write tools', async () => {
    let capturedToolNames: string[] = []
    const host = await createHost({
      sandboxMode: 'workspace-write',
      ptcHandler: async (spec) => {
        const toolsNs = spec.bindings.find(ns => ns.global === 'tools')
        capturedToolNames = Object.keys(toolsNs?.functions ?? {}).sort()
        return { logs: ['inspected'], value: { ok: true } }
      },
    })

    // Register a mix of read, write, dynamic, interaction, delegation, and excluded tools.
    host.ctx.tools.register(defineTool({
      name: 'kb_search',
      description: 'Read-only knowledge search',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { query: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { hits: { type: 'array', items: { type: 'string' } } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => ({ hits: ['a'] }),
    }))

    host.ctx.tools.register(defineTool({
      name: 'write_file',
      description: 'Write workspace file',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'written' }],
      },
      execute: async () => ({}),
    }))

    host.ctx.tools.register(defineTool({
      name: 'shell',
      description: 'Run shell command (dynamic classifier)',
      planAccess: () => 'read',
      parameters: { cmd: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'ran' }],
      },
      execute: async () => ({}),
    }))

    host.ctx.tools.register(defineTool({
      name: 'observe_act',
      description: 'UI action tool',
      planAccess: 'interaction',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'acted' }],
      },
      execute: async () => ({}),
    }))

    host.ctx.tools.register(defineTool({
      name: 'workflow',
      description: 'Workflow tool even if marked read',
      planAccess: 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'wf' }],
      },
      execute: async () => ({}),
    }))

    host.ctx.tools.register(defineTool({
      name: 'avenlo_observe_windows',
      description: 'Observe windows even if marked read',
      planAccess: 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'windows' }],
      },
      execute: async () => ({}),
    }))

    host.ctx.tools.register(defineTool({
      name: 'avenlo_observe_screen',
      description: 'Observe screen even if marked read',
      planAccess: 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'screen' }],
      },
      execute: async () => ({}),
    }))

    const excludedMutatingObsTools = [
      'avenlo_observe_act',
      'avenlo_browser_act',
      'avenlo_observe_ptc',
      'avenlo_observe_save_skill',
      'avenlo_observe_replay_skill',
      'avenlo_observe_l1',
    ] as const

    for (const mutatingName of excludedMutatingObsTools) {
      host.ctx.tools.register(defineTool({
        name: mutatingName,
        description: `Mutating observation tool ${mutatingName} even if marked read`,
        planAccess: 'read',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false },
          render: () => [{ type: 'text', text: mutatingName }],
        },
        execute: async () => ({}),
      }))
    }

    host.ctx.tools.register(defineTool({
      name: 'avenlo_observe_list_skills',
      description: 'Read-only desktop skill index',
      planAccess: 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'skills' }],
      },
      execute: async () => ({}),
    }))

    const rootAgent = await host.createRoot('ro-ptc-whitelist')
    const collectedNames = explainPlugin.collectReadonlyTools(rootAgent.ctx.tools, rootAgent).map(item => item.name)
    expect(collectedNames).toContain('kb_search')
    expect(collectedNames).toContain('avenlo_observe_windows')
    expect(collectedNames).toContain('avenlo_observe_screen')
    expect(collectedNames).toContain('avenlo_observe_list_skills')
    for (const mutatingName of excludedMutatingObsTools) {
      expect(collectedNames).not.toContain(mutatingName)
      expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has(mutatingName)).toBe(true)
    }
    expect(collectedNames).not.toContain(explainPlugin.EXPLAIN_TOOL_NAME)
    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_windows')).toBe(false)
    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_screen')).toBe(false)
    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has('avenlo_observe_list_skills')).toBe(false)
    expect(explainPlugin.MAX_READONLY_PTC_OUTPUT_BYTES).toBe(16 * 1024)
    const toolDef = rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent)
    expect(toolDef).toBeDefined()
    expect(toolDef?.planAccess).toBe('read')
    expect(toolDef?.timeoutMs).toBe(60_000)
    expect(toolDef?.isConcurrencySafe?.({ code: 'return 1' })).toBe(false)

    const result = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-whitelist'),
      arguments: {
        code: 'return { done: true }',
        purpose: 'Verify strict read-only allowlist',
      },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(result.isError).toBe(false)
    expect(capturedToolNames).toContain('kb_search')
    expect(capturedToolNames).toContain('avenlo_observe_windows')
    expect(capturedToolNames).toContain('avenlo_observe_screen')
    expect(capturedToolNames).toContain('avenlo_observe_list_skills')
    for (const mutatingName of excludedMutatingObsTools) {
      expect(capturedToolNames).not.toContain(mutatingName)
    }
    expect(capturedToolNames).not.toContain(explainPlugin.EXPLAIN_TOOL_NAME)
    expect(capturedToolNames).not.toContain(explainPlugin.READONLY_PTC_TOOL_NAME)
    expect(capturedToolNames).not.toContain('workflow')
    expect(capturedToolNames).not.toContain('run_code')
    expect(capturedToolNames).not.toContain('write_file')
    expect(capturedToolNames).not.toContain('shell')
    expect(capturedToolNames).not.toContain('observe_act')

    // Verify strictReadOnly and read-only sandboxPolicy override even when standing mode is workspace-write.
    expect(host.runtime?.requests).toHaveLength(1)
    const req = host.runtime?.requests[0]
    expect(req?.strictReadOnly).toBe(true)
    expect(req?.sandboxPolicy?.mode).toBe('read-only')
    expect(req !== undefined && 'stateOwner' in req ? Reflect.get(req, 'stateOwner') : undefined).toBeUndefined()
  })

  it('routes nested tool calls through ctx.tools.execute guards with parent token and blocks denied calls', async () => {
    const guardedCalls: Array<{ name: string; hasParent: boolean; rootCallId: string }> = []
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const toolsNs = spec.bindings.find(ns => ns.global === 'tools')
        const readDoc = toolsNs?.functions['read_doc']
        const secretDoc = toolsNs?.functions['secret_doc']
        if (!readDoc || !secretDoc) throw new Error('expected read bindings')

        const allowed = await readDoc({ id: 'doc-1' })
        let deniedMessage = ''
        try {
          await secretDoc({ id: 'secret-1' })
        } catch (error: unknown) {
          deniedMessage = error instanceof Error ? error.message : String(error)
        }
        return {
          logs: ['nested-check'],
          value: { allowed, deniedMessage },
        }
      },
    })

    host.ctx.tools.register(defineTool({
      name: 'read_doc',
      description: 'Read public document',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { id: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, text: { type: 'string' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async args => ({ id: args.id, text: `content:${args.id}` }),
    }))

    host.ctx.tools.register(defineTool({
      name: 'secret_doc',
      description: 'Read restricted document',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { id: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async args => ({ id: args.id }),
    }))

    // Register a ToolGuard simulating practice/mandate enforcement.
    host.ctx.tools.guard((exec: Readonly<ToolExecution>) => {
      if (exec.name === 'read_doc' || exec.name === 'secret_doc') {
        guardedCalls.push({
          name: exec.name,
          hasParent: exec.parent !== undefined,
          rootCallId: String(exec.rootCallId),
        })
      }
      if (exec.name === 'secret_doc') {
        return 'practice guard denied secret_doc'
      }
      return undefined
    })

    const rootAgent = await host.createRoot('ro-ptc-guard')
    const result = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-guard'),
      arguments: { code: 'return await tools.read_doc({ id: "doc-1" })' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected success')

    const payload = assertReadonlyPtcOutput(result.value)
    expect(payload.ok).toBe(true)
    expect(payload.toolCalls).toBe(2)
    expect(payload.output).toContain('content:doc-1')
    expect(payload.output).toContain('practice guard denied secret_doc')
    expect(guardedCalls).toEqual([
      { name: 'read_doc', hasParent: true, rootCallId: 'call-ro-guard' },
      { name: 'secret_doc', hasParent: true, rootCallId: 'call-ro-guard' },
    ])
  })

  it('enforces the max nested tool-call cap (40 calls)', async () => {
    let executedCount = 0
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const ping = spec.bindings.find(ns => ns.global === 'tools')?.functions['ping_ro']
        if (!ping) throw new Error('missing ping_ro')
        for (let i = 0; i < explainPlugin.MAX_READONLY_PTC_TOOL_CALLS + 5; i += 1) {
          await ping({ index: i })
        }
        return { logs: [], value: { done: true } }
      },
    })

    host.ctx.tools.register(defineTool({
      name: 'ping_ro',
      description: 'Read-only ping',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { index: { type: 'integer', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { n: { type: 'integer' } } },
        render: (_a, v) => [{ type: 'text', text: String(v.n) }],
      },
      execute: async (args) => {
        executedCount += 1
        return { n: args.index }
      },
    }))

    const rootAgent = await host.createRoot('ro-ptc-cap')
    const result = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-cap'),
      arguments: { code: 'for (let i = 0; i < 45; i++) await tools.ping_ro({ index: i })' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(result.isError).toBe(true)
    expect(executedCount).toBe(explainPlugin.MAX_READONLY_PTC_TOOL_CALLS)
    expect(JSON.stringify(result)).toContain('40')
  })

  it('truncates oversized UTF-8 output within 16 KiB without splitting multi-byte characters and rejects >32 KiB code', async () => {
    const hugeChineseOutput = '中文数据分析结果🚀'.repeat(4_000)
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async () => ({
        logs: ['开始汇总'],
        value: hugeChineseOutput,
      }),
    })

    const rootAgent = await host.createRoot('ro-ptc-truncate')

    // 1. Oversized output gets truncated cleanly within 16 KiB UTF-8 bytes.
    const truncatedResult = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-truncate'),
      arguments: { code: 'return "huge"' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(truncatedResult.isError).toBe(false)
    if (truncatedResult.isError) throw new Error('expected success')

    const payload = assertReadonlyPtcOutput(truncatedResult.value)
    expect(payload.truncated).toBe(true)
    expect(Buffer.byteLength(payload.output, 'utf8')).toBeLessThanOrEqual(explainPlugin.MAX_READONLY_PTC_OUTPUT_BYTES)
    expect(payload.output).toContain('已按 UTF-8 字节截断')
    // Ensure no broken UTF-16 surrogate or replacement char introduced by truncation.
    expect(payload.output).not.toContain('\uFFFD')

    // 2. Oversized code (> 32 KiB) is rejected before invoking ptcRuntime.
    const oversizedCode = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-oversized-code'),
      arguments: { code: `return "${'a'.repeat(explainPlugin.MAX_READONLY_PTC_CODE_BYTES + 16)}"` },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(oversizedCode.isError).toBe(true)
    expect(JSON.stringify(oversizedCode)).toContain('超过上限')
  })

  it('skips registration and fails closed when ptcRuntime.supportsStrictReadOnlyProcess is undefined or false', async () => {
    for (const strictFlag of [undefined, false] as const) {
      let ran = false
      const host = await createHost({
        sandboxMode: 'read-only',
        hasSupportsStrictReadOnlyProcess: true,
        supportsStrictReadOnlyProcess: strictFlag,
        ptcHandler: async () => {
          ran = true
          return { logs: [], value: { ok: true } }
        },
      })
      const rootAgent = await host.createRoot(`ro-ptc-strict-${String(strictFlag)}`)
      // Plugin-level registration gate: never expose avenlo_readonly_ptc on non-strict runtimes.
      expect(rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent)).toBeUndefined()

      // Defense-in-depth: direct registerReadonlyPtcTool still fails closed at execution time.
      const lifetime = new AbortController()
      const disposeDirect = explainPlugin.registerReadonlyPtcTool(rootAgent, host.ctx, lifetime.signal)
      try {
        const res = await host.ctx.tools.execute({
          name: explainPlugin.READONLY_PTC_TOOL_NAME,
          callId: ToolCallId(`call-ro-strict-${String(strictFlag)}`),
          arguments: { code: 'return 1' },
          agent: rootAgent,
          signal: new AbortController().signal,
        })
        expect(res.isError).toBe(true)
        expect(ran).toBe(false)
        expect(JSON.stringify(res)).toContain('strictReadOnly')
      } finally {
        disposeDirect()
        lifetime.abort()
      }
    }
  })

  it('excludes web_fetch and web_search from readonly PTC bindings even when registered with planAccess read', async () => {
    let seenBindingNames: string[] = []
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        seenBindingNames = Object.keys(spec.bindings[0]?.functions ?? {})
        return { logs: [], value: { ok: true } }
      },
    })

    const okOutput = {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true } },
      },
      render: () => [{ type: 'text' as const, text: 'ok' }],
    } as const

    for (const netTool of ['web_fetch', 'web_search'] as const) {
      const disposeNet = host.ctx.tools.register(defineTool({
        name: netTool,
        planAccess: 'read',
        description: `read-marked external ${netTool}`,
        parameters: {},
        output: okOutput,
        async execute() { return { ok: true } },
      }))
      cleanups.push(async () => { disposeNet() })
    }
    const disposeLocal = host.ctx.tools.register(defineTool({
      name: 'local_inspect',
      planAccess: 'read',
      description: 'safe local inspect',
      parameters: {},
      output: okOutput,
      async execute() { return { ok: true } },
    }))
    cleanups.push(async () => { disposeLocal() })

    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has('web_fetch')).toBe(true)
    expect(explainPlugin.READONLY_PTC_EXCLUDED_TOOLS.has('web_search')).toBe(true)

    const rootAgent = await host.createRoot('ro-ptc-exclude-web')
    const res = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-exclude-web'),
      arguments: { code: 'return 1' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected readonly PTC success')
    const payload = assertReadonlyPtcOutput(res.value)
    expect(payload.availableTools).toContain('local_inspect')
    expect(payload.availableTools).not.toContain('web_fetch')
    expect(payload.availableTools).not.toContain('web_search')
    expect(seenBindingNames).not.toContain('web_fetch')
    expect(seenBindingNames).not.toContain('web_search')
  })

  it('allows batched avenlo_observe_windows and avenlo_observe_screen in RAM capped to 16 KiB with zero %TEMP% spill', async () => {
    const { readdirSync } = await import('node:fs')
    const beforeSpill = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))

    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const fns = spec.bindings[0]?.functions
        const winFn = fns?.['avenlo_observe_windows']
        const scrFn = fns?.['avenlo_observe_screen']
        if (!winFn || !scrFn) throw new Error('expected observation bindings')
        const windows = await winFn({})
        const screen = await scrFn({})
        return { logs: ['obs-batch'], value: { windows, screen } }
      },
    })

    host.ctx.tools.register(defineTool({
      name: 'avenlo_observe_windows',
      description: 'Read-only window list',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'integer' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => ({ count: 2 }),
    }))

    host.ctx.tools.register(defineTool({
      name: 'avenlo_observe_screen',
      description: 'Read-only screen UIA/OCR snapshot',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ocrText: { type: 'string' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => ({ ocrText: '界面文本'.repeat(8_000) }),
    }))

    const rootAgent = await host.createRoot('ro-ptc-obs-cap')
    const res = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-obs-cap'),
      arguments: { code: 'return { w: await tools.avenlo_observe_windows({}), s: await tools.avenlo_observe_screen({}) }' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })

    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected success')
    const payload = assertReadonlyPtcOutput(res.value)
    expect(payload.toolCalls).toBe(2)
    expect(payload.truncated).toBe(true)
    expect(explainPlugin.MAX_READONLY_PTC_OUTPUT_BYTES).toBe(16 * 1024)
    expect(Buffer.byteLength(payload.output, 'utf8')).toBeLessThanOrEqual(explainPlugin.MAX_READONLY_PTC_OUTPUT_BYTES)
    expect(payload.output).not.toContain('\uFFFD')

    const afterSpill = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsh-tool-spill-')))
    const created = [...afterSpill].filter(n => !beforeSpill.has(n))
    expect(created).toEqual([])
  })

  it('discovers and invokes deferred static planAccess === "read" tools safely without exposing write tools or bloating schemas afterwards', async () => {
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const toolsNs = spec.bindings[0]?.functions
        const kbFn = toolsNs?.['kb_deferred_lookup']
        if (!kbFn) throw new Error('expected kb_deferred_lookup in readonly PTC bindings')
        const out = await kbFn({ query: 'quarterly-report' })
        return { logs: ['deferred-ok'], value: out }
      },
    })

    let lookupCalls = 0
    await host.ctx.plugin(explainPlugin.AvenloToolDeferralService)
    const deferral = host.ctx.get('avenloToolDeferral')!
    const rootAgent = await host.createRoot('ro-ptc-deferred')

    deferral.registerAgentTool(rootAgent, defineTool({
      name: 'kb_deferred_lookup',
      description: 'Deferred read-only KB lookup',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { query: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { hits: { type: 'array', items: { type: 'string' } } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async (args) => {
        lookupCalls += 1
        return { hits: [`doc:${args.query}`] }
      },
    }))

    deferral.registerAgentTool(rootAgent, defineTool({
      name: 'kb_deferred_write',
      description: 'Deferred write KB mutation',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'wrote' }],
      },
      execute: async () => ({}),
    }))

    deferral.registerAgentTool(rootAgent, defineTool({
      name: 'deferred_dynamic_tool',
      description: 'Dynamic planAccess must never enter readonly PTC',
      planAccess: () => 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'dyn' }],
      },
      execute: async () => ({}),
    }))

    deferral.registerAgentTool(rootAgent, defineTool({
      name: 'avenlo_observe_act',
      description: 'Excluded mutating tool even if read',
      planAccess: 'read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false },
        render: () => [{ type: 'text', text: 'act' }],
      },
      execute: async () => ({}),
    }))

    // Activate avenlo_readonly_ptc via avenlo_tools_search while keeping kb_deferred_lookup deferred.
    const searchRes = await host.ctx.tools.execute({
      name: explainPlugin.AVENLO_TOOLS_SEARCH_NAME,
      callId: ToolCallId('call-search-ro-ptc'),
      arguments: { query: 'avenlo_readonly_ptc', limit: 1 },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)
    expect(rootAgent.ctx.tools.schemas(rootAgent).map(s => s.name)).toContain(explainPlugin.READONLY_PTC_TOOL_NAME)
    expect(rootAgent.ctx.tools.schemas(rootAgent).map(s => s.name)).not.toContain('kb_deferred_lookup')
    const collected = explainPlugin.collectReadonlyTools(rootAgent.ctx.tools, rootAgent)
    const collectedNames = collected.map(item => item.name)
    expect(collectedNames).toContain('kb_deferred_lookup')
    expect(collectedNames).not.toContain('kb_deferred_write')
    expect(collectedNames).not.toContain('deferred_dynamic_tool')
    expect(collectedNames).not.toContain('avenlo_observe_act')

    const res = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-deferred-ok'),
      arguments: { code: 'return await tools.kb_deferred_lookup({ query: "quarterly-report" })' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(res.isError).toBe(false)
    if (res.isError) throw new Error('expected readonly PTC deferred call success')
    const payload = assertReadonlyPtcOutput(res.value)
    expect(lookupCalls).toBe(1)
    expect(payload.availableTools).toContain('kb_deferred_lookup')
    expect(payload.output).toContain('doc:quarterly-report')
    // Symmetric restoration: kb_deferred_lookup stays deferred after readonly PTC finishes!
    expect(rootAgent.ctx.tools.schemas(rootAgent).map(s => s.name)).not.toContain('kb_deferred_lookup')
  })

  it('refcounts concurrent invocations of the same deferred read-only tool without premature disposal', async () => {
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const fn = spec.bindings[0]?.functions['kb_concurrent_ro']
        if (!fn) throw new Error('expected kb_concurrent_ro')
        const [a, b] = await Promise.all([fn({ id: 'first' }), fn({ id: 'second' })])
        return { logs: [], value: { a, b } }
      },
    })

    let invokeCalls = 0
    await host.ctx.plugin(explainPlugin.AvenloToolDeferralService)
    const deferral = host.ctx.get('avenloToolDeferral')!
    const rootAgent = await host.createRoot('ro-ptc-deferred-concurrent')
    const origInvoke = deferral.invokeReadonlyDeferredTool!.bind(deferral)
    deferral.invokeReadonlyDeferredTool = (agent, toolName, runner) => {
      invokeCalls += 1
      return origInvoke(agent, toolName, runner)
    }

    let firstFinished!: () => void
    const firstDone = new Promise<void>((resolve) => { firstFinished = resolve })
    deferral.registerAgentTool(rootAgent, defineTool({
      name: 'kb_concurrent_ro',
      description: 'Concurrent deferred read-only tool',
      planAccess: 'read',
      isConcurrencySafe: () => true,
      parameters: { id: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, stillVisible: { type: 'boolean' } } },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async (args) => {
        if (args.id === 'first') {
          await new Promise(resolve => setTimeout(resolve, 15))
          firstFinished()
        } else {
          await firstDone
          await new Promise(resolve => setTimeout(resolve, 15))
        }
        return { id: args.id, stillVisible: rootAgent.ctx.tools.get('kb_concurrent_ro', rootAgent) !== undefined }
      },
    }))

    const searchRes = await host.ctx.tools.execute({
      name: explainPlugin.AVENLO_TOOLS_SEARCH_NAME,
      callId: ToolCallId('call-search-ro-ptc-conc'),
      arguments: { query: 'avenlo_readonly_ptc', limit: 1 },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)

    const res = await host.ctx.tools.execute({
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      callId: ToolCallId('call-ro-deferred-conc'),
      arguments: { code: 'return await Promise.all([tools.kb_concurrent_ro({ id: "first" }), tools.kb_concurrent_ro({ id: "second" })])' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(res.isError).toBe(false)
    expect(invokeCalls).toBe(2)
    if (!res.isError) {
      const payload = assertReadonlyPtcOutput(res.value)
      expect(payload.output).toContain('"stillVisible": true')
    }
    expect(rootAgent.ctx.tools.schemas(rootAgent).map(s => s.name)).not.toContain('kb_concurrent_ro')
  })

  it('skips avenlo_readonly_ptc registration when mounted sandbox reports non-full enforcement via status() or confine()', async () => {
    const scenarios = [
      {
        label: 'status-partial',
        sandbox: { status: () => ({ enforcement: 'partial' }) },
        expectedMounted: false,
      },
      {
        label: 'status-none',
        sandbox: { status: () => ({ enforcement: 'none' }) },
        expectedMounted: false,
      },
      {
        label: 'status-full',
        sandbox: { status: () => ({ enforcement: 'full' }) },
        expectedMounted: true,
      },
      {
        label: 'confine-partial-windows',
        sandbox: {
          confine: async (argv: readonly string[]) => ({ argv: [...argv], enforcement: 'partial' }),
        },
        expectedMounted: false,
      },
      {
        label: 'confine-full',
        sandbox: {
          confine: async (argv: readonly string[]) => ({ argv: [...argv], enforcement: 'full' }),
        },
        expectedMounted: true,
      },
    ] as const

    for (const scenario of scenarios) {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
      ctx.llm.registerAdapter(['mock'], new MockAdapter())
      const loop = await mountAgentLoopTestHarness(ctx)
      ctx.provide('sandbox' as never, scenario.sandbox as never)
      await ctx.plugin({
        name: `fake-ptc-${scenario.label}`,
        apply(pluginCtx: Context) {
          new FakePtcRuntime(pluginCtx, async () => ({ logs: [], value: { ok: true } }), true)
        },
      })
      await ctx.plugin(explainPlugin)

      const rootAgent = await loop.create(
        SessionId(`ro-ptc-sandbox-${scenario.label}`),
        { provider: 'mock', model: 'mock' },
        { cwd: workspaceDir },
      )
      expect(rootAgent.ctx.tools.get(explainPlugin.EXPLAIN_TOOL_NAME, rootAgent), scenario.label).toBeDefined()
      const mounted = rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent) !== undefined
      expect(mounted, scenario.label).toBe(scenario.expectedMounted)
    }
  })

  it('logs a one-time diagnostic info message when skipping avenlo_readonly_ptc on partial sandboxes', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    ctx.llm.registerAdapter(['mock'], new MockAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const infoSpy = vi.spyOn(ctx.logger, 'info')
    ctx.provide('sandbox' as never, {
      status: () => ({ backend: 'windows-acl', enforcement: 'partial' }),
    } as never)
    await ctx.plugin({
      name: 'fake-ptc-diag',
      apply(pluginCtx: Context) {
        new FakePtcRuntime(pluginCtx, async () => ({ logs: [], value: { ok: true } }), true)
      },
    })
    await ctx.plugin(explainPlugin)

    const rootAgent = await loop.create(
      SessionId('ro-ptc-diag-win-acl'),
      { provider: 'mock', model: 'mock' },
      { cwd: workspaceDir },
    )
    expect(rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent)).toBeUndefined()
    const skipLogs = infoSpy.mock.calls.filter(call => String(call[0]).includes('skipping %s'))
    expect(skipLogs).toHaveLength(1)
    expect(skipLogs[0]?.[1]).toBe(explainPlugin.READONLY_PTC_TOOL_NAME)
    expect(String(skipLogs[0]?.[2])).toContain('windows-acl')
    expect(String(skipLogs[0]?.[2])).toContain('partial')
    expect(String(skipLogs[0]?.[0])).toContain('Seatbelt')
    expect(String(skipLogs[0]?.[0])).toContain('bwrap')
  })

  it('does not call exec.deferContext for sub-tool additionalContexts after the run has aborted', async () => {
    const abortController = new AbortController()
    const deferContextSpy = vi.fn()
    const host = await createHost({
      sandboxMode: 'read-only',
      ptcHandler: async (spec) => {
        const fn = spec.bindings[0]?.functions['late_context_tool']
        if (fn === undefined) throw new Error('missing late_context_tool binding')
        let caught: unknown
        try {
          await fn({})
        } catch (error) {
          caught = error
        }
        return { logs: [], value: { caughtMessage: caught instanceof Error ? caught.message : '' } }
      },
    })
    host.ctx.tools.register(defineTool({
      name: 'late_context_tool',
      planAccess: 'read',
      description: 'fixture returning additionalContexts after abort',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
        render: () => [{ type: 'text' as const, text: 'ok' }],
      },
      async execute() {
        return { ok: true }
      },
    }))
    const origExecute = host.ctx.tools.execute.bind(host.ctx.tools)
    vi.spyOn(host.ctx.tools, 'execute').mockImplementation(async (input) => {
      if (input.name === 'late_context_tool') {
        abortController.abort(new Error('outer cancelled'))
        return {
          isError: false,
          content: [{ type: 'text', text: 'ok' }],
          value: { ok: true },
          additionalContexts: [createUserMessage({ content: [{ type: 'text', text: 'late context' }], source: { kind: 'user' } })],
        }
      }
      return origExecute(input)
    })

    const rootAgent = await host.createRoot('ro-ptc-abort-defer')
    const ptcTool = rootAgent.ctx.tools.get(explainPlugin.READONLY_PTC_TOOL_NAME, rootAgent)!
    const fakeExec = {
      callId: ToolCallId('call-ro-abort-defer'),
      rootCallId: ToolCallId('call-ro-abort-defer'),
      token: Symbol('ro-abort-defer'),
      name: explainPlugin.READONLY_PTC_TOOL_NAME,
      schema: { name: ptcTool.name, description: ptcTool.description, parameters: ptcTool.parameters },
      arguments: { code: 'return 1' },
      agent: rootAgent,
      signal: abortController.signal,
      deferContext: deferContextSpy,
    } as never

    const output = assertReadonlyPtcOutput(await ptcTool.execute({ code: 'return 1' }, fakeExec))
    expect(output.output).toContain('已丢弃 late_context_tool 的结果')
    expect(deferContextSpy).not.toHaveBeenCalled()
  })
})
