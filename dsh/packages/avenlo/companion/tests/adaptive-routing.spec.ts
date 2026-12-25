/**
 * KV-Cache-safe bidirectional adaptive reasoning-effort routing tests
 * (`@deepseek-ai/dsh-avenlo-companion/adaptive-routing`).
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { installModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { installModelSelectionProjection, modelSelectionProjection } from '../../../api/session-controller/src/model-selection-projection.ts'
import { agentPresetProjectionDefinition } from '../../../preset/agent-preset-registry/src/session.ts'
import * as JsonlSessionPersistence from '../../../session/session-persistence-jsonl/src/index.ts'
import adaptiveRouting, {
  classifyStepComplexity,
  isGuiAutomationToolName,
  resolveEffortForTier,
} from '../src/adaptive-routing.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
})

function runAgentRequest(ctx: Context, agent: unknown, reasoningEffort: string, turn = 1, step = 1) {
  return ctx.serial('agent/request', {
    agent: agent as never,
    turn,
    step,
    signal: new AbortController().signal,
  }, async () => ({
    provider: 'deepseek',
    model: 'deepseek-flash',
    reasoningEffort: ReasoningEffortId(reasoningEffort),
    messages: [],
  }))
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

const FIVE_LEVEL_EFFORTS = [
  { id: ReasoningEffortId('off'), name: 'Off' },
  { id: ReasoningEffortId('low'), name: 'Low' },
  { id: ReasoningEffortId('high'), name: 'High' },
  { id: ReasoningEffortId('xhigh'), name: 'Extra High' },
  { id: ReasoningEffortId('max'), name: 'Max' },
] as const

const TWO_LEVEL_EFFORTS = [
  { id: ReasoningEffortId('off'), name: 'Off' },
  { id: ReasoningEffortId('high'), name: 'High' },
] as const

type ScriptedStepAction =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly name: string; readonly arguments: Record<string, unknown> }

class MultiModelRoutingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  onRequest: ((request: GenerateOptions, index: number) => ScriptedStepAction | undefined) | undefined

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (provider === 'deepseek' && model === 'deepseek-flash') {
      return Promise.resolve({
        provider,
        id: model,
        name: 'DeepSeek Flash',
        context: { contextWindow: 131_072 },
        defaultMaxTokens: 16_384,
        systemPromptUpdate: 'in-history',
        toolUpdate: 'addition-only',
        reasoning: {
          efforts: [...FIVE_LEVEL_EFFORTS],
          defaultEffort: ReasoningEffortId('high'),
        },
      })
    }
    if (provider === 'aliyun-bailian' && (model === 'qwen-plus' || model === 'qwen-flash')) {
      return Promise.resolve({
        provider,
        id: model,
        name: model === 'qwen-plus' ? 'Qwen Plus' : 'Qwen Flash',
        context: { contextWindow: 1_000_000 },
        defaultMaxTokens: 32_768,
        reasoning: {
          efforts: [...TWO_LEVEL_EFFORTS],
        },
      })
    }
    if (provider === 'aliyun-bailian' && model === 'qwen-vl-max') {
      return Promise.resolve({
        provider,
        id: model,
        name: 'Qwen VL Max',
        context: { contextWindow: 131_072 },
        defaultMaxTokens: 8_192,
      })
    }
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      reasoning: {
        efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }],
        defaultEffort: ReasoningEffortId('off'),
      },
    })
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.length
    this.requests.push(request)
    const action = this.onRequest?.(request, index) ?? { kind: 'text', text: 'ok' }
    if (action.kind === 'tool') {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`call-${index}`),
          name: action.name,
          arguments: JSON.stringify(action.arguments),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: action.text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: action.text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function userMessage(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function collectRequestHeaders(session: { seq: number; eventAt: (seq: SessionSeq) => SessionEvent | undefined }) {
  const headers: Extract<SessionEvent, { type: 'request/header' }>[] = []
  for (let i = 0; i < session.seq; i += 1) {
    const event = session.eventAt(SessionSeq(i))
    if (event?.type === 'request/header') headers.push(event)
  }
  return headers
}

function systemTextsOf(request: GenerateOptions): string {
  return request.messages
    .filter(message => message.role === 'system')
    .flatMap(message => message.content)
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')
}

describe('Adaptive reasoning-effort routing', () => {
  it('classifies light companionship/lookup, medium single-file edits, and heavy debugging/architecture bidirectionally', () => {
    expect(classifyStepComplexity({
      userText: '早安呀，今天有点累，陪我聊两句吧',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    }).tier).toBe('light')

    expect(classifyStepComplexity({
      userText: '帮我查一下 package.json 的版本号',
      step: 2,
      turnToolNames: ['read'],
      turnErrorCount: 0,
      lastStepToolNames: ['read'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    }).tier).toBe('light')

    expect(classifyStepComplexity({
      userText: '帮我在 src/utils.ts 里添加一个 clamp 辅助函数',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    }).tier).toBe('medium')

    const arch = classifyStepComplexity({
      userText: '请排查这个并发 race condition 并给出架构重构方案',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })
    expect(arch.tier).toBe('heavy')
    expect(arch.escalateToMax).toBe(true)

    const repeatedErr = classifyStepComplexity({
      userText: '运行测试并修好它',
      step: 3,
      turnToolNames: ['read', 'bash', 'bash'],
      turnErrorCount: 2,
      lastStepToolNames: ['bash'],
      lastStepHadError: true,
      distinctWriteTargets: 1,
    })
    expect(repeatedErr.tier).toBe('heavy')
    expect(repeatedErr.escalateToMax).toBe(true)

    for (const failurePrompt of ['这个error怎么解决', '为什么测试失败了', '出现bug了怎么修', '程序crash了', '报了个错误']) {
      expect(classifyStepComplexity({
        userText: failurePrompt,
        step: 1,
        turnToolNames: [],
        turnErrorCount: 0,
        lastStepToolNames: [],
        lastStepHadError: false,
        distinctWriteTargets: 0,
      }).tier).toBe('heavy')
    }

    // Read-then-edit 'medium' turn keeps 'medium' floor after a clean read.
    expect(classifyStepComplexity({
      userText: '帮我在 src/clamp.ts 里修改 clamp 函数边界',
      step: 2,
      turnToolNames: ['read'],
      turnErrorCount: 0,
      lastStepToolNames: ['read'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    }).tier).toBe('medium')
  })

  it('maps tiers cleanly across 5-level, multi-level-with-off, binary 2-level, and non-reasoning model families', async () => {
    const adapter = new MultiModelRoutingAdapter()
    const deepseekInfo = await adapter.resolveModel('deepseek', 'deepseek-flash')
    const qwenInfo = await adapter.resolveModel('aliyun-bailian', 'qwen-plus')
    const vlInfo = await adapter.resolveModel('aliyun-bailian', 'qwen-vl-max')
    const threeLevelWithOff: LlmResolvedModelInfo = {
      provider: 'multi',
      id: 'multi-3-with-off',
      name: 'Multi 3 With Off',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('medium'), name: 'Medium' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    }
    const noneBinaryInfo: LlmResolvedModelInfo = {
      provider: 'aliyun-bailian',
      id: 'qwen-none-binary',
      name: 'Qwen None Binary',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('none'), name: 'None' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    }
    const cfg = {
      enableCapabilityElevation: true,
      lightEffortOrder: ['low', 'minimal', 'off'],
      mediumEffortOrder: ['medium', 'high', 'low'],
      heavyEffortOrder: ['xhigh', 'high'],
    }

    expect(resolveEffortForTier('light', false, deepseekInfo, ReasoningEffortId('high'), cfg)).toBe('low')
    expect(resolveEffortForTier('medium', false, deepseekInfo, ReasoningEffortId('high'), cfg)).toBe('high')
    expect(resolveEffortForTier('heavy', false, deepseekInfo, ReasoningEffortId('high'), cfg)).toBe('xhigh')
    expect(resolveEffortForTier('heavy', true, deepseekInfo, ReasoningEffortId('high'), cfg)).toBe('max')

    // Multi-level models with 'off' never flip into 'off' when thinking started enabled,
    // and never flip out of 'off' when thinking started disabled.
    expect(resolveEffortForTier('light', false, threeLevelWithOff, ReasoningEffortId('high'), cfg)).toBe('medium')
    expect(resolveEffortForTier('light', false, deepseekInfo, ReasoningEffortId('off'), cfg)).toBeUndefined()
    expect(resolveEffortForTier('heavy', true, deepseekInfo, ReasoningEffortId('off'), cfg)).toBeUndefined()

    // Binary thinking models (['off', 'high'] / ['none', 'high']) stay pinned to avoid enable_thinking KV-cache breaks.
    expect(resolveEffortForTier('light', false, qwenInfo, undefined, cfg)).toBeUndefined()
    expect(resolveEffortForTier('medium', false, qwenInfo, ReasoningEffortId('high'), cfg)).toBeUndefined()
    expect(resolveEffortForTier('heavy', true, qwenInfo, ReasoningEffortId('off'), cfg)).toBeUndefined()
    expect(resolveEffortForTier('light', false, noneBinaryInfo, ReasoningEffortId('high'), cfg)).toBeUndefined()

    expect(resolveEffortForTier('light', false, vlInfo, undefined, cfg)).toBeUndefined()
    expect(resolveEffortForTier('heavy', true, vlInfo, undefined, cfg)).toBeUndefined()
  })

  it('beats installModelSelection stripping, avoids loggedHeader poisoning, preserves KV prefix & warm persona', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['deepseek', 'aliyun-bailian'], adapter)

    let failCount = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'Read a file.',
      parameters: { path: { type: 'string', required: true } },
      async execute() { return [{ type: 'text', text: '{"version":"1.0.0"}' }] },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'bash',
      description: 'Run shell command.',
      parameters: { command: { type: 'string', required: true } },
      async execute() {
        failCount += 1
        throw new Error(`test failure #${failCount}`)
      },
    }))

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-5level'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    agent.ctx.on('agent/request', async (_payload, next) => ({
      ...await next(),
      temperature: 0.7,
    }))

    // Simulate session-controller's SelectionRef coupled with installModelSelection:
    // after a request/header is logged, selection.current falls back to loggedHeader.config.
    const selection: ModelSelectionRef = {
      get current() {
        const header = agent.session.requestHeader()
        if (header === undefined) {
          return { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('high') }
        }
        return {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: header.config.reasoningEffort }),
        }
      },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)
    ctx.systemPrompt.section({
      name: 'companion-persona',
      order: 100,
      interpolate: false,
      text: () => 'Warm empathetic companion persona always active.',
    })

    // Turn 1: Emotional companionship greeting -> 'light' -> 'low', persona & temperature preserved.
    adapter.onRequest = (_req, idx) => {
      if (idx === 1) return { kind: 'tool', name: 'bash', arguments: { command: 'pnpm test' } }
      if (idx === 2) return { kind: 'tool', name: 'bash', arguments: { command: 'pnpm test' } }
      return { kind: 'text', text: 'done' }
    }
    agent.followup(userMessage('早安呀，今天好累，陪我聊两句'))
    await agent.whenIdle()
    expect(adapter.requests[0]?.reasoningEffort).toBe('low')
    expect(adapter.requests[0]?.temperature).toBe(0.7)
    expect(systemTextsOf(adapter.requests[0]!)).toContain('Warm empathetic companion persona always active.')

    // Turn 2: Debugging turn with 2 tool failures -> Step 1 'xhigh', Step 2 'xhigh', Step 3 'max' (no Step-1 'low' poisoning!).
    agent.followup(userMessage('帮我排障这个测试失败并修复它'))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe('xhigh')
    expect(adapter.requests[2]?.reasoningEffort).toBe('xhigh')
    expect(adapter.requests[3]?.reasoningEffort).toBe('max')

    // Turn 3: Medium single-file edit -> restores baseline 'high' (not poisoned by 'max' or 'low').
    adapter.onRequest = () => ({ kind: 'text', text: 'edited' })
    agent.followup(userMessage('帮我在 src/math.ts 里修改 clamp 函数边界'))
    await agent.whenIdle()
    expect(adapter.requests[4]?.reasoningEffort).toBe('high')

    // Verify KV-cache prefix stability: provider/model/system/tools invariant and startsSeries never flips on effort changes.
    for (const req of adapter.requests) {
      expect(req.provider).toBe('deepseek')
      expect(req.model).toBe('deepseek-flash')
      expect(systemTextsOf(req)).toBe(systemTextsOf(adapter.requests[0]!))
      expect(req.tools?.map(t => t.name)).toEqual(adapter.requests[0]?.tools?.map(t => t.name))
    }
    const headers = collectRequestHeaders(agent.session)
    expect(headers[0]?.data.reason).toBe('initial')
    expect(headers[0]?.data.startsSeries).toBeUndefined()
    for (const later of headers.slice(1)) {
      expect(later.data.startsSeries).toBeUndefined()
    }
  })

  it('keeps binary-thinking 2-level qwen-plus/qwen-flash pinned without flipping off <-> high mid-session', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['aliyun-bailian'], adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'bash',
      description: 'Run shell command.',
      parameters: { command: { type: 'string', required: true } },
      async execute() { throw new Error('boom') },
    }))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-2level-qwen-high'), {
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
      reasoningEffort: ReasoningEffortId('high'),
    })
    const selection: ModelSelectionRef = {
      get current() {
        const header = agent.session.requestHeader()
        if (header === undefined) {
          return { provider: 'aliyun-bailian', model: 'qwen-plus', reasoningEffort: ReasoningEffortId('high') }
        }
        return {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: header.config.reasoningEffort }),
        }
      },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)

    // Light greeting MUST NOT flip enable_thinking from 'high' to 'off'.
    agent.followup(userMessage('你好呀'))
    await agent.whenIdle()
    expect(adapter.requests[0]?.reasoningEffort).toBe('high')

    adapter.onRequest = (_req, idx) => (idx === 1 ? { kind: 'tool', name: 'bash', arguments: { command: 'test' } } : { kind: 'text', text: 'fixed' })
    agent.followup(userMessage('帮我 debug 这个崩溃并分析根因'))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe('high')
    expect(adapter.requests[2]?.reasoningEffort).toBe('high')

    // Session starting with thinking 'off' MUST NOT flip to 'high' on heavy prompts either.
    const offAgent = await loop.create(SessionId('adaptive-2level-qwen-off'), {
      provider: 'aliyun-bailian',
      model: 'qwen-flash',
      reasoningEffort: ReasoningEffortId('off'),
    })
    adapter.onRequest = () => ({ kind: 'text', text: 'ok' })
    offAgent.followup(userMessage('请排查这个并发 race condition 并重构架构'))
    await offAgent.whenIdle()
    expect(adapter.requests[3]?.reasoningEffort).toBe('off')
  })

  it('respects explicit user model/selection effort locks 100% and resumes routing when unlocked', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['deepseek'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-user-lock'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    const selection: ModelSelectionRef = {
      current: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('high') },
      assembled: undefined,
    }
    installModelSelection(agent.ctx, selection)

    // User explicitly locks reasoningEffort: 'max' via model/selection.
    const locked = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('max') }
    agent.session.append('model/selection', locked)
    selection.current = locked

    agent.followup(userMessage('你好'))
    await agent.whenIdle()
    expect(adapter.requests[0]?.reasoningEffort).toBe('max')

    // Even after a light acknowledgement, the explicit lock stays respected.
    agent.followup(userMessage('谢谢'))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe('max')

    // User unlocks effort by selecting model without reasoningEffort.
    const unlocked = { provider: 'deepseek', model: 'deepseek-flash' }
    agent.session.append('model/selection', unlocked)
    selection.current = unlocked

    agent.followup(userMessage('早安'))
    await agent.whenIdle()
    expect(adapter.requests[2]?.reasoningEffort).toBe('low')
  })

  it('leaves subagents and unsupported/single-level models untouched', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['deepseek', 'aliyun-bailian'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const root = await loop.create(SessionId('adaptive-root-for-subagent'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    const childHandle = await ctx.agents.create({
      sessionId: SessionId('adaptive-subagent-child'),
      parentAgent: root,
      meta: { origin: 'subagent', parentSession: root.session.id },
      agentOptions: {
        provider: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: ReasoningEffortId('high'),
      },
    })
    cleanups.push(() => childHandle.dispose())

    childHandle.agent.followup(userMessage('你好'))
    await childHandle.agent.whenIdle()
    expect(adapter.requests[0]?.reasoningEffort).toBe('high')

    const vlAgent = await loop.create(SessionId('adaptive-vl-single'), {
      provider: 'aliyun-bailian',
      model: 'qwen-vl-max',
    })
    vlAgent.followup(userMessage('你好'))
    await vlAgent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBeUndefined()
  })

  it('achieves 40%-60% reasoning/weighted token cost savings on realistic mixed trajectories across 5-level and 2-level models', async () => {
    const runMixedTrajectory = async (provider: string, model: string) => {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      installModelSelectionProjection(ctx)
      const adapter = new MultiModelRoutingAdapter()
      ctx.llm.registerAdapter([provider], adapter)
      ctx.tools.register(defineContentToolFixture({
        name: 'read',
        description: 'Read a file.',
        parameters: { path: { type: 'string', required: true } },
        async execute() { return [{ type: 'text', text: 'const version = "2.0.0"' }] },
      }))
      ctx.tools.register(defineContentToolFixture({
        name: 'edit',
        description: 'Edit a file.',
        parameters: { path: { type: 'string', required: true } },
        async execute() { return [{ type: 'text', text: 'updated' }] },
      }))
      ctx.tools.register(defineContentToolFixture({
        name: 'bash',
        description: 'Run test.',
        parameters: { command: { type: 'string', required: true } },
        async execute() { throw new Error('race condition assertion failed') },
      }))

      const loop = await mountAgentLoopTestHarness(ctx)
      await ctx.plugin(adaptiveRouting)

      const agent = await loop.create(SessionId(`traj-${provider}-${model}`), {
        provider,
        model,
      })

      // 10-step mixed-complexity trajectory:
      // 6 light (companionship, short Q&A, 2x read+reply) + 2 medium (edit+reply) + 2 heavy (debug+bash error)
      let stepCounter = 0
      adapter.onRequest = () => {
        stepCounter += 1
        if (stepCounter === 3) return { kind: 'tool', name: 'read', arguments: { path: 'package.json' } }
        if (stepCounter === 5) return { kind: 'tool', name: 'read', arguments: { path: 'README.md' } }
        if (stepCounter === 7) return { kind: 'tool', name: 'edit', arguments: { path: 'src/clamp.ts' } }
        if (stepCounter === 9) return { kind: 'tool', name: 'bash', arguments: { command: 'vitest run' } }
        return { kind: 'text', text: 'ok' }
      }

      // Turn 1 (1 step, light companionship)
      agent.followup(userMessage('早安，今天开始干活啦'))
      await agent.whenIdle()
      // Turn 2 (1 step, light short Q&A)
      agent.followup(userMessage('TypeScript 里 Omit 和 Exclude 区别是什么？'))
      await agent.whenIdle()
      // Turn 3 (2 steps, light lookup + continuation)
      agent.followup(userMessage('查看 package.json 里的版本号'))
      await agent.whenIdle()
      // Turn 4 (2 steps, light lookup + continuation)
      agent.followup(userMessage('看看 README.md 的第一段'))
      await agent.whenIdle()
      // Turn 5 (2 steps, medium single-file edit)
      agent.followup(userMessage('帮我在 src/clamp.ts 里修改 clamp 函数参数校验'))
      await agent.whenIdle()
      // Turn 6 (2 steps, heavy debugging + error escalation)
      agent.followup(userMessage('帮我排查这个 race condition 报错 TypeError: undefined at src/queue.ts:42:5'))
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(10)
      return adapter.requests
    }

    // Reasoning-token budget model grounded in effort levels (baseline = 'high' = 1_800 reasoning tokens/step).
    const effortCost = (effort: string | undefined): number => {
      switch (effort) {
        case 'off': return 0
        case 'low': return 250
        case 'medium': return 900
        case 'high':
        case undefined: return 1_800
        case 'xhigh': return 2_400
        case 'max': return 2_700
        default: return 1_800
      }
    }

    const deepseekReqs = await runMixedTrajectory('deepseek', 'deepseek-flash')
    expect(deepseekReqs.slice(0, 6).map(r => r.reasoningEffort)).toEqual(['low', 'low', 'low', 'low', 'low', 'low'])
    expect(deepseekReqs.slice(6, 8).map(r => r.reasoningEffort)).toEqual(['high', 'high'])
    expect(deepseekReqs.slice(8, 10).map(r => r.reasoningEffort)).toEqual(['max', 'max'])

    const baselineDeepseekCost = 10 * effortCost('high')
    const adaptiveDeepseekCost = deepseekReqs.reduce((acc, req) => acc + effortCost(req.reasoningEffort), 0)
    const deepseekSavings = (baselineDeepseekCost - adaptiveDeepseekCost) / baselineDeepseekCost
    expect(deepseekSavings).toBeGreaterThanOrEqual(0.40)
    expect(deepseekSavings).toBeLessThanOrEqual(0.60)

    // Binary-thinking Qwen stays pinned across all 10 steps (never flips off <-> high and never busts KV-Cache).
    const qwenReqs = await runMixedTrajectory('aliyun-bailian', 'qwen-plus')
    expect(qwenReqs.map(r => r.reasoningEffort)).toEqual(Array.from({ length: 10 }, () => undefined))
  })

  it('persists explicit model/selection lock and avoids baselineEffort poisoning across JsonlSessionPersistence resume', async () => {
    const persistenceRoot = await makeTempDir('avenlo-adaptive-resume-')
    const lockedSessionId = SessionId('resume-locked-session')
    const unlockedDeepseekId = SessionId('resume-unlocked-deepseek')
    const unlockedQwenId = SessionId('resume-unlocked-qwen')

    const bootHost = async (adapter: MultiModelRoutingAdapter) => {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
      await mountAgentLoopTestDependencies(ctx, {
        systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
      })
      installModelSelectionProjection(ctx)
      ctx.llm.registerAdapter(['deepseek', 'aliyun-bailian'], adapter)
      const loop = await mountAgentLoopTestHarness(ctx)
      await ctx.plugin(adaptiveRouting)
      return { ctx, loop }
    }

    const mountSessionControllerSelection = (
      agent: Awaited<ReturnType<Awaited<ReturnType<typeof bootHost>>['loop']['create']>>,
      fallback: { provider: string; model: string; reasoningEffort?: ReasoningEffortId },
    ) => {
      let pendingLock: { provider: string; model: string; reasoningEffort?: ReasoningEffortId } | undefined
      const selection: ModelSelectionRef = {
        get current() {
          if (pendingLock !== undefined) return pendingLock
          const header = agent.session.requestHeader()
          if (header === undefined) return fallback
          return {
            provider: header.config.provider,
            model: header.config.model,
            ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: header.config.reasoningEffort }),
          }
        },
        set current(next) {
          pendingLock = next
        },
        assembled: undefined,
      }
      installModelSelection(agent.ctx, selection)
      agent.ctx.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'request/header') {
          pendingLock = undefined
        }
      })
      return selection
    }

    // Process 1: run Turn 1 and persist to JSONL.
    const adapter1 = new MultiModelRoutingAdapter()
    const host1 = await bootHost(adapter1)

    // (a) Locked model/selection ('high') -> Turn 1 consumes pending lock into request/header.
    const lockedAgent1 = await host1.loop.create(lockedSessionId, {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    const lockedSel = mountSessionControllerSelection(lockedAgent1, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('high'),
    })
    const explicit = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('high') }
    lockedAgent1.session.append('model/selection', explicit)
    lockedSel.current = explicit
    lockedAgent1.followup(userMessage('你好'))
    await lockedAgent1.whenIdle()
    expect(adapter1.requests[0]?.reasoningEffort).toBe('high')
    expect(host1.ctx.sessionProjections.stateOf(lockedAgent1.session, 'modelSelection')?.pending).toBeNull()

    // (b) Unlocked 5-level -> Turn 1 routes light ('low'); binary 2-level stays pinned (never flips off <-> high).
    const deepseek1 = await host1.loop.create(unlockedDeepseekId, {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    mountSessionControllerSelection(deepseek1, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('high'),
    })
    deepseek1.followup(userMessage('早安'))
    await deepseek1.whenIdle()
    expect(adapter1.requests[1]?.reasoningEffort).toBe('low')

    const qwen1 = await host1.loop.create(unlockedQwenId, {
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
    })
    mountSessionControllerSelection(qwen1, {
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
    })
    qwen1.followup(userMessage('早安'))
    await qwen1.whenIdle()
    expect(adapter1.requests[2]?.reasoningEffort).toBeUndefined()

    const offDeepseekId = SessionId('resume-off-deepseek')
    const offDeepseek1 = await host1.loop.create(offDeepseekId, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('off'),
    })
    mountSessionControllerSelection(offDeepseek1, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('off'),
    })
    offDeepseek1.followup(userMessage('请排查并发 race condition'))
    await offDeepseek1.whenIdle()
    expect(adapter1.requests[3]?.reasoningEffort).toBe('off')

    await host1.ctx.fiber.dispose()

    // Process 2: fresh Context + JsonlSessionPersistence + ctx.agents.resume().
    const adapter2 = new MultiModelRoutingAdapter()
    const host2 = await bootHost(adapter2)

    // (a) Resumed locked session: Turn 2 '晚安呀' MUST stay 'high' (not downgraded to 'low').
    const resumedLocked = await host2.ctx.agents.resume({
      resumeSessionId: lockedSessionId,
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      setup: (_agentCtx, agent) => {
        mountSessionControllerSelection(agent, { provider: 'deepseek', model: 'deepseek-flash' })
      },
    })
    resumedLocked.agent.followup(userMessage('晚安呀'))
    await resumedLocked.agent.whenIdle()
    expect(adapter2.requests[0]?.reasoningEffort).toBe('high')

    // (b) Resumed unlocked 5-level session: Turn 2 medium edit MUST restore 'high' (not poisoned by 'low').
    const resumedDeepseek = await host2.ctx.agents.resume({
      resumeSessionId: unlockedDeepseekId,
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      setup: (_agentCtx, agent) => {
        mountSessionControllerSelection(agent, { provider: 'deepseek', model: 'deepseek-flash' })
      },
    })
    resumedDeepseek.agent.followup(userMessage('帮我在 src/math.ts 里修改 clamp 函数边界'))
    await resumedDeepseek.agent.whenIdle()
    expect(adapter2.requests[1]?.reasoningEffort).toBe('high')

    // (c) Resumed unlocked binary 2-level session: stays pinned (no off <-> high flip across resume).
    const resumedQwen = await host2.ctx.agents.resume({
      resumeSessionId: unlockedQwenId,
      agentOptions: { provider: 'aliyun-bailian', model: 'qwen-plus' },
      setup: (_agentCtx, agent) => {
        mountSessionControllerSelection(agent, { provider: 'aliyun-bailian', model: 'qwen-plus' })
      },
    })
    resumedQwen.agent.followup(userMessage('帮我在 src/math.ts 里修改 clamp 函数边界'))
    await resumedQwen.agent.whenIdle()
    expect(adapter2.requests[2]?.reasoningEffort).toBeUndefined()

    // (d) Resumed multi-level session that started thinking-off: stays 'off' across resume (polarity preserved).
    const resumedOffDeepseek = await host2.ctx.agents.resume({
      resumeSessionId: offDeepseekId,
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      setup: (_agentCtx, agent) => {
        mountSessionControllerSelection(agent, { provider: 'deepseek', model: 'deepseek-flash' })
      },
    })
    resumedOffDeepseek.agent.followup(userMessage('请排查并发 race condition'))
    await resumedOffDeepseek.agent.whenIdle()
    expect(adapter2.requests[3]?.reasoningEffort).toBe('off')
  })

  it('ignores transient tryGenerateEphemeral requests and preserves medium tier across read-then-edit steps', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    const basePrepareCall = adapter.prepareCall.bind(adapter)
    adapter.prepareCall = async (...args) => {
      const prepared = await basePrepareCall(...args)
      return { ...prepared, streamEphemeral: options => prepared.stream(options) }
    }
    ctx.llm.registerAdapter(['deepseek'], adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'Read a file.',
      parameters: { path: { type: 'string', required: true } },
      async execute() { return [{ type: 'text', text: 'export const clamp = (n: number) => n' }] },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'edit',
      description: 'Edit a file.',
      parameters: { path: { type: 'string', required: true } },
      async execute() { return [{ type: 'text', text: 'edited' }] },
    }))
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-ephemeral-and-read-then-edit'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })

    // Ephemeral call before Turn 1: router skips it so it never captures baseline or mutates routing state.
    const preTitle = await agent.tryGenerateEphemeral({
      prompt: 'Generate short title',
      signal: new AbortController().signal,
      preferLowReasoning: false,
    })
    expect(preTitle).toEqual({ kind: 'text', text: 'ok' })
    expect(adapter.requests[0]?.reasoningEffort).toBe('high')

    // Turn 1: heavy debugging prompt -> 'max'.
    agent.followup(userMessage('排查这个并发 race condition'))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe('max')

    // Ephemeral call AFTER a heavy turn while idle (default preferLowReasoning: true): stays 'low' and does not poison state.
    const postTitle = await agent.tryGenerateEphemeral({
      prompt: 'Generate short title',
      signal: new AbortController().signal,
    })
    expect(postTitle).toEqual({ kind: 'text', text: 'ok' })
    expect(adapter.requests[2]?.reasoningEffort).toBe('off')

    // Turn 2: medium read-then-edit turn -> Step 1 'high', Step 2 (after clean read) stays 'high', Step 3 (after edit) stays 'high'.
    let stepIdx = 0
    adapter.onRequest = () => {
      stepIdx += 1
      if (stepIdx === 1) return { kind: 'tool', name: 'read', arguments: { path: 'src/clamp.ts' } }
      if (stepIdx === 2) return { kind: 'tool', name: 'edit', arguments: { path: 'src/clamp.ts' } }
      return { kind: 'text', text: 'done' }
    }
    agent.followup(userMessage('帮我在 src/clamp.ts 里修改 clamp 函数边界'))
    await agent.whenIdle()
    expect(adapter.requests.slice(3, 6).map(r => r.reasoningEffort)).toEqual(['high', 'high', 'high'])
  })

  it('elevates short /plan prompts to heavy reasoning and floors active /goal follow-ups at medium without breaking KV cache', async () => {
    const planShort = classifyStepComplexity({
      userText: '规划一下权限模块',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      planModeActive: true,
    })
    expect(planShort.tier).toBe('heavy')
    expect(planShort.reason).toBe('plan-mode-active')

    const goalFloor = classifyStepComplexity({
      userText: '继续',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      activeGoal: true,
    })
    expect(goalFloor.tier).toBe('medium')
    expect(goalFloor.reason).toBe('active-goal-floor')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['deepseek'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-plan-mode'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })

    // Turn 1: casual short greeting -> 'low'.
    agent.followup(userMessage('你好呀'))
    await agent.whenIdle()
    expect(adapter.requests[0]?.reasoningEffort).toBe('low')

    // Activate /plan -> even a short prompt elevates to 'xhigh' while keeping provider/model invariant.
    agent.session.append('command/run', {
      commandId: brandString<Branded<'CommandId'>>('cmd-plan-enter'),
      name: 'plan',
      args: '',
      source: { kind: 'user' },
    })
    agent.followup(userMessage('帮我设计权限模块'))
    await agent.whenIdle()
    expect(adapter.requests[1]?.reasoningEffort).toBe('xhigh')
    expect(adapter.requests[1]?.provider).toBe('deepseek')
    expect(adapter.requests[1]?.model).toBe('deepseek-flash')

    // Leave /plan via /plan off -> short chat returns to 'low'.
    agent.session.append('command/run', {
      commandId: brandString<Branded<'CommandId'>>('cmd-plan-exit'),
      name: 'plan',
      args: 'off',
      source: { kind: 'user' },
    })
    agent.followup(userMessage('好的谢谢'))
    await agent.whenIdle()
    expect(adapter.requests[2]?.reasoningEffort).toBe('low')
  })

  it('keeps pure companion/greeting prompts on light across all 5 presets and applies calibrated per-preset rules', () => {
    const base = {
      step: 1,
      turnToolNames: [] as string[],
      turnErrorCount: 0,
      lastStepToolNames: [] as string[],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    }

    // Pure companion/greeting & short non-technical lookup stay 'light' on ALL 5 presets (including super-agent).
    for (const agentPreset of ['standard', 'minimal', 'super-agent', 'ptc', 'cordis', undefined]) {
      expect(classifyStepComplexity({
        ...base,
        agentPreset,
        userText: '早安呀，今天好累，陪我聊两句吧',
      }).tier).toBe('light')

      expect(classifyStepComplexity({
        ...base,
        agentPreset,
        userText: 'TypeScript 里 Omit 和 Exclude 区别是什么？',
      }).tier).toBe('light')
    }

    // super-agent: short technical path/code-fence/length escalates to heavy while pure chat stayed light above.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '看看 src/app.ts',
    }).tier).toBe('heavy')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '解释这段:\n```ts\nconst x = 1\n```',
    }).tier).toBe('heavy')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '请梳理一下当前模块的结构和主要职责，'.repeat(15),
    }).tier).toBe('heavy')

    // super-agent: brief scoped task without path/code fence stays medium; lightweight continuation stays light.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '把刚才那个按钮文案改一下',
    }).tier).toBe('medium')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '查一下最新版本是多少',
      step: 2,
      turnToolNames: ['web_search'],
      lastStepToolNames: ['web_search'],
    }).tier).toBe('light')

    // super-agent: aggressive error, write target, step, and orchestration escalation + escalateToMax thresholds.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '继续',
      step: 2,
      turnToolNames: ['read'],
      turnErrorCount: 1,
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: false, reason: 'super-agent-tool-error' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '继续',
      step: 2,
      turnToolNames: ['edit'],
      lastStepToolNames: ['edit'],
      distinctWriteTargets: 1,
    })).toMatchObject({ tier: 'heavy', escalateToMax: false })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '继续',
      step: 3,
      turnToolNames: ['read', 'read'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: false })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '继续',
      step: 4,
      turnToolNames: ['read', 'read', 'read'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: true })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '并行调研这个模块',
      step: 2,
      turnToolNames: ['subagent_fork'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: false, reason: 'heavy-orchestration-synthesis' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: '并行调研这个模块',
      step: 3,
      turnToolNames: ['workflow', 'read'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: true, reason: 'deep-multi-step' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'super-agent',
      userText: 'TypeError: bad value',
      step: 2,
      turnToolNames: ['bash'],
      turnErrorCount: 1,
      lastStepToolNames: ['bash'],
      lastStepHadError: true,
    })).toMatchObject({ tier: 'heavy', escalateToMax: true })

    // minimal: bounded <=280 initial shell task & !isInitialStep pwsh/bash continuations stay light up to step 5.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '用 pwsh 把 package.json 里的版本号改一下',
    })).toMatchObject({ tier: 'light', reason: 'minimal-shell-task' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '检查一下版本',
      step: 5,
      turnToolNames: ['pwsh', 'bash', 'read', 'pwsh'],
      lastStepToolNames: ['pwsh'],
      distinctWriteTargets: 1,
    })).toMatchObject({ tier: 'light', reason: 'minimal-shell-continuation' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '检查一下版本',
      step: 3,
      turnToolNames: ['pwsh'],
      lastStepToolNames: [],
    })).toMatchObject({ tier: 'light', reason: 'minimal-shell-continuation' })

    // minimal: step 6, writeTargets === 2, turnErrorCount === 1 after prior failure,
    // length > 280, activeGoal -> medium; raised heavy & escalateToMax thresholds.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '检查一下版本',
      step: 3,
      turnErrorCount: 1,
      lastStepHadError: false,
      turnToolNames: ['pwsh', 'pwsh'],
      lastStepToolNames: ['pwsh'],
    })).toMatchObject({ tier: 'medium', reason: 'minimal-moderate-task' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '继续',
      step: 6,
      turnToolNames: ['pwsh', 'pwsh', 'pwsh', 'pwsh', 'pwsh'],
      lastStepToolNames: ['pwsh'],
    })).toMatchObject({ tier: 'medium', reason: 'minimal-moderate-task' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '继续',
      step: 2,
      turnToolNames: ['pwsh'],
      lastStepToolNames: ['pwsh'],
      distinctWriteTargets: 2,
    })).toMatchObject({ tier: 'medium', reason: 'minimal-moderate-task' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '你好',
      activeGoal: true,
    })).toMatchObject({ tier: 'medium', reason: 'active-goal-floor' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: `\`\`\`ts\n${'x'.repeat(700)}\n\`\`\``,
    }).tier).toBe('medium')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: `\`\`\`ts\n${'x'.repeat(1200)}\n\`\`\``,
    })).toMatchObject({ tier: 'heavy', escalateToMax: false, reason: 'dense-technical-prompt' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '继续',
      step: 7,
      turnToolNames: ['pwsh'],
      lastStepToolNames: ['pwsh'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: false })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '继续',
      step: 8,
      turnToolNames: ['pwsh'],
      lastStepToolNames: ['pwsh'],
    })).toMatchObject({ tier: 'heavy', escalateToMax: true })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '继续',
      step: 2,
      turnToolNames: ['pwsh'],
      lastStepToolNames: ['pwsh'],
      distinctWriteTargets: 3,
    })).toMatchObject({ tier: 'heavy', escalateToMax: true })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'minimal',
      userText: '规划一下命令顺序',
      planModeActive: true,
    })).toMatchObject({ tier: 'heavy', escalateToMax: false, reason: 'plan-mode-active' })

    // ptc: !isInitialStep 1-step run_code light lookup stays light (with activeGoal floor);
    // batch escalates at >=2 tools or step>=4, dense code >=450.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: '查一下 package.json 的版本号',
      step: 2,
      turnToolNames: ['run_code'],
      lastStepToolNames: ['run_code'],
    })).toMatchObject({ tier: 'light', reason: 'ptc-light-continuation' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: '查一下 package.json 的版本号',
      step: 2,
      turnToolNames: ['run_code'],
      lastStepToolNames: ['run_code'],
      activeGoal: true,
    })).toMatchObject({ tier: 'medium', reason: 'active-goal-floor' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: '批量修改 src/ 下的导出',
      step: 2,
      turnToolNames: ['run_code'],
      lastStepToolNames: ['run_code'],
    }).tier).toBe('medium')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: '批量修改 src/ 下的导出',
      step: 3,
      turnToolNames: ['read', 'run_code'],
      lastStepToolNames: ['run_code'],
    })).toMatchObject({ tier: 'heavy', reason: 'ptc-batch-processing' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: '批量修改 src/ 下的导出',
      step: 4,
      turnToolNames: ['run_code'],
      lastStepToolNames: ['run_code'],
    })).toMatchObject({ tier: 'heavy', reason: 'ptc-batch-processing' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'ptc',
      userText: `\`\`\`ts\n${'a'.repeat(450)}\n\`\`\``,
    })).toMatchObject({ tier: 'heavy', reason: 'ptc-dense-code-prompt' })

    // cordis: simple config question stays medium;
    // step >= 4 with cordis_inspect_* or cordis path or multi-target wiring escalates to heavy.
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'cordis',
      userText: '检查插件配置',
      step: 2,
      turnToolNames: ['cordis_inspect_list'],
      lastStepToolNames: ['cordis_inspect_list'],
    }).tier).toBe('medium')
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'cordis',
      userText: '检查插件配置',
      step: 4,
      turnToolNames: ['cordis_inspect_list'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', reason: 'cordis-plugin-authoring' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'cordis',
      userText: '查看 packages/bundle/web-app/cordis.patch.yml 挂载项',
      step: 4,
      turnToolNames: ['read', 'read', 'read'],
      lastStepToolNames: ['read'],
    })).toMatchObject({ tier: 'heavy', reason: 'cordis-plugin-authoring' })
    expect(classifyStepComplexity({
      ...base,
      agentPreset: 'cordis',
      userText: '接线新插件',
      step: 2,
      turnToolNames: ['cordis_inspect_query', 'edit', 'write'],
      lastStepToolNames: ['write'],
    })).toMatchObject({ tier: 'heavy', reason: 'cordis-plugin-authoring' })
  })

  it('resolves agentPreset via optional lookup, agentPreset projection, agent-preset/selected, and header without KV-cache breaks or /model lock overrides', async () => {
    interface DynamicServiceProvider {
      provide(name: string, value: unknown): void
    }

    // 1. Optional ctx.get('agentPresets')?.composedPreset(agent.ctx) takes precedence over projection & header.
    const ctx1 = new Context()
    cleanups.push(() => ctx1.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx1, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx1)
    ctx1.sessionProjections.register(agentPresetProjectionDefinition)
    let composedId: string | undefined = 'super-agent'
    const provider1: DynamicServiceProvider = ctx1
    provider1.provide('agentPresets', {
      composedPreset: () => composedId,
    })
    ctx1.tools.register(defineContentToolFixture({
      name: 'pwsh',
      description: 'Run PowerShell.',
      parameters: { command: { type: 'string', required: true } },
      async execute() { return [{ type: 'text', text: 'v1.0.0' }] },
    }))
    const adapter1 = new MultiModelRoutingAdapter()
    ctx1.llm.registerAdapter(['deepseek'], adapter1)
    const loop1 = await mountAgentLoopTestHarness(ctx1)
    await ctx1.plugin(adaptiveRouting)

    const agent1 = await loop1.create(SessionId('preset-optional-service'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })

    // Pure companion chat stays 'low' even on super-agent.
    agent1.followup(userMessage('早安呀，今天好累，陪我聊两句'))
    await agent1.whenIdle()
    expect(adapter1.requests[0]?.reasoningEffort).toBe('low')

    // Short technical path prompt escalates to 'xhigh' under super-agent.
    agent1.followup(userMessage('看看 src/app.ts'))
    await agent1.whenIdle()
    expect(adapter1.requests[1]?.reasoningEffort).toBe('xhigh')

    // Manual /model lock is respected 100% under super-agent (even on technical prompts).
    const agentSelection: ModelSelectionRef = {
      current: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('low') },
      assembled: undefined,
    }
    installModelSelection(agent1.ctx, agentSelection)
    agent1.session.append('model/selection', {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('low'),
    })
    agent1.followup(userMessage('看看 src/app.ts 并重构架构'))
    await agent1.whenIdle()
    expect(adapter1.requests[2]?.reasoningEffort).toBe('low')

    // Unlock and clear composedPreset -> falls back to 'agentPreset' projection ('minimal' via agent-preset/selected).
    agent1.session.append('model/selection', { provider: 'deepseek', model: 'deepseek-flash' })
    agentSelection.current = { provider: 'deepseek', model: 'deepseek-flash' }
    composedId = undefined
    agent1.session.append('agent-preset/selected', { agentPreset: 'minimal' })
    let pwshStep = 0
    adapter1.onRequest = () => {
      pwshStep += 1
      return pwshStep === 1 ? { kind: 'tool', name: 'pwsh', arguments: { command: 'node -v' } } : { kind: 'text', text: 'done' }
    }
    agent1.followup(userMessage('用 pwsh 把 package.json 里的版本号改一下'))
    await agent1.whenIdle()
    expect(adapter1.requests.slice(3, 5).map(r => r.reasoningEffort)).toEqual(['low', 'low'])

    // Verify 0 KV-cache breaks: provider, model, system prompt, and tools remain invariant across preset switches & effort changes.
    for (const req of adapter1.requests) {
      expect(req.provider).toBe('deepseek')
      expect(req.model).toBe('deepseek-flash')
      expect(systemTextsOf(req)).toBe(systemTextsOf(adapter1.requests[0]!))
      expect(req.tools?.map(t => t.name)).toEqual(adapter1.requests[0]?.tools?.map(t => t.name))
    }
    for (const header of collectRequestHeaders(agent1.session).slice(1)) {
      expect(header.data.startsSeries).toBeUndefined()
    }

    // 2. Without agentPresets or agentPreset projection: tests runtime fallback on 'agent-preset/selected' + header.agentPreset.
    const ctx2 = new Context()
    cleanups.push(() => ctx2.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx2, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const provider2: DynamicServiceProvider = ctx2
    provider2.provide('agentPresets', {})
    const adapter2 = new MultiModelRoutingAdapter()
    ctx2.llm.registerAdapter(['deepseek'], adapter2)
    await mountAgentLoopTestHarness(ctx2)
    await ctx2.plugin(adaptiveRouting)

    const headerHandle = await ctx2.agents.create({
      sessionId: SessionId('preset-header-fallback'),
      meta: { agentPreset: 'super-agent' },
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    cleanups.push(() => headerHandle.dispose())

    // Reads agent.session.header.agentPreset === 'super-agent'.
    headerHandle.agent.followup(userMessage('看看 src/index.ts'))
    await headerHandle.agent.whenIdle()
    expect(adapter2.requests[0]?.reasoningEffort).toBe('xhigh')

    // Blank 'agent-preset/selected' payload is ignored; valid payload updates fallbackAgentPreset to 'minimal'.
    headerHandle.agent.session.append('agent-preset/selected', { agentPreset: '   ' })
    headerHandle.agent.followup(userMessage('看看 src/index.ts'))
    await headerHandle.agent.whenIdle()
    expect(adapter2.requests[1]?.reasoningEffort).toBe('xhigh')

    headerHandle.agent.session.append('agent-preset/selected', { agentPreset: 'minimal' })
    headerHandle.agent.followup(userMessage('用 pwsh 把 package.json 里的版本号改一下'))
    await headerHandle.agent.whenIdle()
    expect(adapter2.requests[2]?.reasoningEffort).toBe('low')
  })

  it('covers all fallback classification, effort-resolution, projection, and lifecycle branches for 100% coverage', async () => {
    // 1. Additional classifyStepComplexity branches
    // (standard stackTrace step>=4, orchestration+error, dense path-only, turnToolNames fallback, activeGoal).
    expect(classifyStepComplexity({
      userText: 'TypeError: boom',
      step: 4,
      turnToolNames: ['read', 'read', 'read'],
      turnErrorCount: 0,
      lastStepToolNames: ['read'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })).toMatchObject({ tier: 'heavy', escalateToMax: true, reason: 'stack-trace-or-error' })
    expect(classifyStepComplexity({
      userText: '继续',
      step: 2,
      turnToolNames: ['subagent'],
      turnErrorCount: 1,
      lastStepToolNames: ['subagent'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })).toMatchObject({ tier: 'heavy', escalateToMax: true, reason: 'heavy-orchestration-synthesis' })
    expect(classifyStepComplexity({
      userText: `${'描述'.repeat(300)} src/index.ts`,
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })).toMatchObject({ tier: 'heavy', reason: 'dense-technical-prompt' })
    expect(classifyStepComplexity({
      userText: '查一下版本号',
      step: 2,
      turnToolNames: ['read'],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })).toMatchObject({ tier: 'light', reason: 'lightweight-tool-continuation' })
    expect(classifyStepComplexity({
      userText: '看看搭子状态',
      step: 2,
      turnToolNames: ['avenlo_companion_get'],
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_companion_get'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })).toMatchObject({ tier: 'light', reason: 'lightweight-tool-continuation' })
    expect(classifyStepComplexity({
      userText: '查一下版本号',
      step: 2,
      turnToolNames: ['read'],
      turnErrorCount: 0,
      lastStepToolNames: ['read'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      activeGoal: true,
    })).toMatchObject({ tier: 'medium', reason: 'active-goal-floor' })

    // 2. Additional resolveEffortForTier fallback & enableCapabilityElevation=false branches.
    const customInfo: LlmResolvedModelInfo = {
      provider: 'custom',
      id: 'custom-2',
      name: 'Custom 2',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('custom-a'), name: 'A' },
          { id: ReasoningEffortId('custom-b'), name: 'B' },
        ],
        defaultEffort: ReasoningEffortId('custom-b'),
      },
    }
    const twoLevelInfo: LlmResolvedModelInfo = {
      provider: 'qwen',
      id: 'qwen-2',
      name: 'Qwen 2',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    }
    const multiNoDefaultInfo: LlmResolvedModelInfo = {
      provider: 'multi',
      id: 'multi-3',
      name: 'Multi 3',
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
      },
    }
    expect(resolveEffortForTier('light', false, customInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['none'],
      mediumEffortOrder: ['none'],
      heavyEffortOrder: ['none'],
    })).toBe('custom-a')
    expect(resolveEffortForTier('medium', false, customInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['none'],
      mediumEffortOrder: ['none'],
      heavyEffortOrder: ['none'],
    })).toBe('custom-b')
    expect(resolveEffortForTier('medium', false, twoLevelInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['none'],
      mediumEffortOrder: ['none'],
      heavyEffortOrder: ['none'],
    })).toBeUndefined()
    expect(resolveEffortForTier('medium', false, multiNoDefaultInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['none'],
      mediumEffortOrder: ['none'],
      heavyEffortOrder: ['none'],
    })).toBeUndefined()
    expect(resolveEffortForTier('heavy', false, customInfo, ReasoningEffortId('custom-a'), {
      enableCapabilityElevation: false,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['xhigh'],
    })).toBe('custom-a')
    expect(resolveEffortForTier('heavy', false, twoLevelInfo, undefined, {
      enableCapabilityElevation: false,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['xhigh'],
    })).toBeUndefined()
    expect(resolveEffortForTier('heavy', false, multiNoDefaultInfo, undefined, {
      enableCapabilityElevation: false,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['xhigh'],
    })).toBe('high')
    expect(resolveEffortForTier('heavy', false, customInfo, undefined, {
      enableCapabilityElevation: false,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['xhigh'],
    })).toBe('custom-b')
    expect(resolveEffortForTier('heavy', true, customInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['none'],
    })).toBe('custom-b')
    expect(resolveEffortForTier('heavy', false, customInfo, undefined, {
      enableCapabilityElevation: true,
      lightEffortOrder: ['low'],
      mediumEffortOrder: ['medium'],
      heavyEffortOrder: ['none'],
    })).toBe('custom-b')

    // 3. Bare Context without sessionProjections: exercises !hasLiveProjection,
    // fallbackProjection events, LRU eviction (>256 sessions), and disabled/uneligible guards.
    const helperCtx = new Context()
    cleanups.push(() => helperCtx.fiber.dispose())
    await mountAgentLoopTestDependencies(helperCtx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    const helperAdapter = new MultiModelRoutingAdapter()
    const origResolve = helperAdapter.resolveModel.bind(helperAdapter)
    helperAdapter.resolveModel = async (provider, model) => {
      if (model === 'unknown-err') throw new LlmError('unknown model', 'UNKNOWN_MODEL')
      if (model === 'fatal-err') throw new Error('fatal')
      if (model === 'no-default-medium') {
        return {
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('custom-1'), name: 'C1' },
              { id: ReasoningEffortId('custom-2'), name: 'C2' },
            ],
          },
        }
      }
      return origResolve(provider, model)
    }
    helperCtx.llm.registerAdapter(['deepseek'], helperAdapter)
    const helperLoop = await mountAgentLoopTestHarness(helperCtx)
    const minAgent = await helperLoop.create(SessionId('edge-min'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })

    const bareCtx = new Context()
    cleanups.push(() => bareCtx.fiber.dispose())
    const bareProvider: { provide(name: string, value: unknown): void } = bareCtx
    bareProvider.provide('sessionProjections', null)
    bareProvider.provide('agents', { roots: () => [minAgent] })
    bareProvider.provide('llm', helperCtx.llm)
    await bareCtx.plugin(adaptiveRouting)

    const bareEmitter: { emit(name: string, ...args: unknown[]): void } = bareCtx
    bareEmitter.emit('session/event', minAgent.session, { type: 'plan/mode', seq: 0, time: 0, data: { active: true } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'plan/mode', seq: 0, time: 0, data: { active: false } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'plan/mode', seq: 0, time: 0, data: null })
    bareEmitter.emit('session/event', minAgent.session, { type: 'command/run', seq: 0, time: 0, data: { name: 'plan', args: '' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'command/run', seq: 0, time: 0, data: { name: 'plan', args: 'off' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'command/run', seq: 0, time: 0, data: { name: 'plan', args: 123 } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { action: 'create' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { action: 'clear' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { action: 'resume' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { action: 'other', phase: 'other' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { phase: 'active' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: { phase: 'complete' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'goal/change', seq: 0, time: 0, data: null })
    bareEmitter.emit('session/event', minAgent.session, { type: 'model/selection', seq: 0, time: 0, data: null })
    bareEmitter.emit('session/event', minAgent.session, { type: 'model/selection', seq: 0, time: 0, data: { provider: 1, model: 2 } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'model/selection', seq: 0, time: 0, data: { provider: 'deepseek', model: 'deepseek-flash' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'user/message', seq: 0, time: 0, data: { role: 'user', source: { kind: 'task' }, content: [{ type: 'text', text: 'ignored' }] } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'user/message', seq: 0, time: 0, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'user/message', seq: 0, time: 0, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'user/message', seq: 0, time: 0, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c1', name: 'edit', arguments: 'bad-json' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c2', name: 'edit', arguments: '[]' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c3', name: 'edit', arguments: '{"file_path":"a.ts"}' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c4', name: 'write', arguments: '{"filePath":"b.ts"}' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c5', name: 'write', arguments: '{"targetFile":"c.ts"}' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/call', seq: 0, time: 0, data: { id: 'c6', name: 'write', arguments: '{"path":123}' } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/result', seq: 0, time: 0, data: { message: { role: 'tool', toolCallId: 'c1', isError: false, content: [] } } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'tool/result', seq: 0, time: 0, data: { message: { role: 'tool', toolCallId: 'c2', isError: true, content: [] } } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'step/end', seq: 0, time: 0, data: { turn: 1, step: 1 } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'turn/end', seq: 0, time: 0, data: { turn: 99 } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'agent-preset/selected', seq: 0, time: 0, data: null })
    bareEmitter.emit('session/event', minAgent.session, { type: 'request/header', seq: 0, time: 0, data: { header: { config: { provider: 'deepseek', model: 'deepseek-flash' } } } })
    bareEmitter.emit('session/event', minAgent.session, { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } })

    bareEmitter.emit('agent/inbox/claimed', {
      agent: minAgent,
      turn: 1,
      message: createUserMessage({ content: [{ type: 'text', text: 'ignored' }], source: { kind: 'schedule' } }),
    })
    bareEmitter.emit('agent/inbox/claimed', {
      agent: minAgent,
      turn: 1,
      message: createUserMessage({ content: [{ type: 'text', text: '   ' }], source: { kind: 'user' } }),
    })
    await expect(bareCtx.serial('agent/pre-step', {
      agent: minAgent,
      messages: [],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({
      kind: 'enter' as const,
      messages: [createUserMessage({ content: [{ type: 'text', text: '   ' }], source: { kind: 'user' } })],
    }))).resolves.toMatchObject({ kind: 'enter' })

    const statusSpy = vi.spyOn(minAgent, 'status', 'get').mockReturnValue('running')
    await expect(bareCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ reasoningEffort: 'xhigh' })
    statusSpy.mockRestore()

    for (let i = 0; i < 260; i += 1) {
      bareEmitter.emit('session/event', { id: SessionId(`lru-${i}`) }, { type: 'plan/mode', seq: 0, time: 0, data: { active: false } })
    }
    bareEmitter.emit('session/disposed', { id: SessionId('lru-1') })
    bareEmitter.emit('llm/adapters-updated')

    // 4. Exercise planMode/goal/invalid-projection/model-error/agent-request edge branches on a dedicated Context.
    const edgeCtx = new Context()
    cleanups.push(() => edgeCtx.fiber.dispose())
    const edgeProvider: { provide(name: string, value: unknown): void } = edgeCtx
    const projectionState: Record<string, unknown> = {
      modelSelection: {},
      avenloAdaptiveRouting: { invalid: true },
      agentPreset: null,
      plan: { wanted: true },
      goal: { current: { phase: 'active' } },
    }
    edgeProvider.provide('sessionProjections', {
      register: () => () => {},
      stateOf: (_session: unknown, key: string) => projectionState[key],
    })
    edgeProvider.provide('agents', { roots: () => [minAgent] })
    edgeProvider.provide('llm', helperCtx.llm)
    let presetServiceRestrict = false
    let rootPlanRestrict = false
    edgeProvider.provide('planMode', {
      isRestricted: () => rootPlanRestrict,
    })
    const agentCtxProvider: { provide(name: string, value: unknown): void } = minAgent.ctx
    agentCtxProvider.provide('agentPresets', {
      serviceFor: () => (presetServiceRestrict ? { isRestricted: () => true } : undefined),
    })
    let agentPlanRestrict = false
    agentCtxProvider.provide('planMode', { isRestricted: () => agentPlanRestrict })
    await edgeCtx.plugin(adaptiveRouting, { mediumEffortOrder: ['nonexistent'] })

    const reqForEdge = (userText: string, model = 'deepseek-flash', step = 1, turn = 1) => {
      const edgeEmitter: { emit(name: string, ...args: unknown[]): void } = edgeCtx
      edgeEmitter.emit('agent/inbox/claimed', {
        agent: minAgent,
        turn,
        message: createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }),
      })
      return edgeCtx.serial('agent/request', {
        agent: minAgent,
        turn,
        step,
        signal: new AbortController().signal,
      }, async () => ({ provider: 'deepseek', model, messages: [] }))
    }

    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })

    projectionState['plan'] = { ownActive: true }
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })

    projectionState['plan'] = { ownWanted: true }
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })

    projectionState['plan'] = { running: { wanted: true } }
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })

    projectionState['plan'] = {}
    projectionState['goal'] = { current: 'invalid' }
    projectionState['modelSelection'] = { lastUsed: { provider: 1 }, pending: null }
    projectionState['avenloAdaptiveRouting'] = null
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'low' })

    projectionState['goal'] = { current: null }
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'low' })

    presetServiceRestrict = true
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })
    presetServiceRestrict = false

    rootPlanRestrict = true
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })
    rootPlanRestrict = false

    agentPlanRestrict = true
    await expect(reqForEdge('你好')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })
    agentPlanRestrict = false

    // Explicit downstream reasoningEffort override without model/selection -> preserveExplicitEffort leaves it untouched.
    await expect(edgeCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('medium'), messages: [] }))).resolves.toMatchObject({ reasoningEffort: 'medium' })

    // UNKNOWN_MODEL LlmError returns baseConfig untouched; fatal error rejects; no-default-medium triggers chosenEffort===undefined.
    await expect(reqForEdge('你好', 'unknown-err')).resolves.toMatchObject({ model: 'unknown-err' })
    await expect(reqForEdge('你好', 'fatal-err')).rejects.toThrow('fatal')
    await expect(reqForEdge('修改一下按钮文案', 'no-default-medium')).resolves.toMatchObject({ model: 'no-default-medium' })

    // Disabled plugin + non-function sessionProjections
    const disabledCtx = new Context()
    cleanups.push(() => disabledCtx.fiber.dispose())
    const disabledProvider: { provide(name: string, value: unknown): void } = disabledCtx
    disabledProvider.provide('sessionProjections', {})
    disabledProvider.provide('agents', { roots: () => [minAgent] })
    disabledProvider.provide('llm', helperCtx.llm)
    await disabledCtx.plugin(adaptiveRouting, { enabled: false, rootAgentsOnly: false })
    await expect(disabledCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ model: 'deepseek-flash' })

    // rootAgentsOnly: false + missing provider + active step=0 + missing agents service
    const minimalCtx = new Context()
    cleanups.push(() => minimalCtx.fiber.dispose())
    const minimalProvider: { provide(name: string, value: unknown): void } = minimalCtx
    minimalProvider.provide('agents', { roots: () => [minAgent] })
    minimalProvider.provide('llm', helperCtx.llm)
    await minimalCtx.plugin(adaptiveRouting, { rootAgentsOnly: false })
    await expect(minimalCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 0,
      signal: new AbortController().signal,
    }, async () => ({ provider: '', model: '', messages: [] }))).resolves.toMatchObject({ provider: '' })
    await expect(minimalCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 0,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ provider: 'deepseek' })
    const statusSpy2 = vi.spyOn(minAgent, 'status', 'get').mockReturnValue('running')
    await expect(minimalCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 0,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ provider: 'deepseek' })
    statusSpy2.mockRestore()

    // Non-function stateOf on active sessionProjections
    const noStateOfCtx = new Context()
    cleanups.push(() => noStateOfCtx.fiber.dispose())
    const noStateOfProvider: { provide(name: string, value: unknown): void } = noStateOfCtx
    noStateOfProvider.provide('sessionProjections', { register: () => () => {} })
    noStateOfProvider.provide('agents', { roots: () => [minAgent] })
    noStateOfProvider.provide('llm', helperCtx.llm)
    await noStateOfCtx.plugin(adaptiveRouting, { rootAgentsOnly: false })
    await expect(noStateOfCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ reasoningEffort: 'low' })

    const noAgentsCtx = new Context()
    cleanups.push(() => noAgentsCtx.fiber.dispose())
    const noAgentsProvider: { provide(name: string, value: unknown): void } = noAgentsCtx
    noAgentsProvider.provide('agents', undefined)
    noAgentsProvider.provide('llm', helperCtx.llm)
    await noAgentsCtx.plugin(adaptiveRouting, { rootAgentsOnly: true })
    await expect(noAgentsCtx.serial('agent/request', {
      agent: minAgent,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ provider: 'deepseek', model: 'deepseek-flash', messages: [] }))).resolves.toMatchObject({ provider: 'deepseek' })
  })

  it('rescues high-value non-code plain-language short prompts from light tier while keeping pure chat light', () => {
    const decisionStandard = classifyStepComplexity({
      userText: '这两个方案我该选哪个？有没有坑？',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'standard',
    })
    expect(decisionStandard.tier).toBe('heavy')
    expect(decisionStandard.reason).toBe('high-stakes-decision-or-critique')

    const decisionSuper = classifyStepComplexity({
      userText: '这两个方案我该选哪个？有没有坑？',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'super-agent',
    })
    expect(decisionSuper.tier).toBe('heavy')
    expect(decisionSuper.escalateToMax).toBe(true)

    const defenseStandard = classifyStepComplexity({
      userText: '我明天要答辩，帮我梳理下亮点和评委可能会问的刁钻问题',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'standard',
    })
    expect(defenseStandard.tier).toBe('medium')

    const defenseSuper = classifyStepComplexity({
      userText: '我明天要答辩，帮我梳理下亮点和评委可能会问的刁钻问题',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'super-agent',
    })
    expect(defenseSuper.tier).toBe('heavy')
    expect(defenseSuper.reason).toBe('super-agent-high-value-plain-prompt')

    // Emotional life-crossroads prompt asking for real guidance gets thoughtful 'medium' instead of shallow 'light'.
    const crossroads = classifyStepComplexity({
      userText: '我今天有点累，也挺迷茫的，换工作不知道怎么选',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'standard',
    })
    expect(crossroads.tier).toBe('heavy')

    // Pure warmth / greeting stays fast & light.
    expect(classifyStepComplexity({
      userText: '早安呀，今天有点累，陪我聊两句吧',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      agentPreset: 'standard',
    }).tier).toBe('light')
  })

  it('exempts 8+ healthy GUI automation steps from heavy/max escalation while escalating on 2+ consecutive GUI errors', async () => {
    expect(isGuiAutomationToolName('avenlo_observe_screen')).toBe(true)
    expect(isGuiAutomationToolName('avenlo_observe_windows')).toBe(true)
    expect(isGuiAutomationToolName('avenlo_observe_act')).toBe(true)
    expect(isGuiAutomationToolName('browser_click')).toBe(true)
    expect(isGuiAutomationToolName('cua_type')).toBe(true)
    expect(isGuiAutomationToolName('bash')).toBe(false)
    expect(isGuiAutomationToolName('edit')).toBe(false)

    const guiTools10 = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_navigate',
      'browser_click',
      'cua_click',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_click',
      'avenlo_observe_screen',
    ]

    for (const agentPreset of ['standard', 'minimal', 'super-agent', 'ptc', 'cordis'] as const) {
      const healthyResult = classifyStepComplexity({
        userText: '帮我打开桌面窗口并点击导出按钮',
        step: 11,
        turnToolNames: guiTools10,
        turnErrorCount: 0,
        lastStepToolNames: ['avenlo_observe_screen'],
        lastStepHadError: false,
        distinctWriteTargets: 0,
        agentPreset,
      })
      expect(healthyResult.tier).not.toBe('heavy')
      expect(healthyResult.escalateToMax).toBe(false)
      expect(healthyResult.reason).not.toBe('deep-multi-step')
    }

    // Explicit escalation (deep architecture prompt or 2+ consecutive GUI errors) still escalates to heavy + max.
    const twoConsecutiveGuiErrs = classifyStepComplexity({
      userText: '帮我点击保存按钮',
      step: 4,
      turnToolNames: ['avenlo_observe_screen', 'avenlo_observe_act', 'avenlo_observe_act'],
      turnErrorCount: 2,
      lastStepToolNames: ['avenlo_observe_act'],
      lastStepHadError: true,
      distinctWriteTargets: 0,
      consecutiveGuiErrors: 2,
    })
    expect(twoConsecutiveGuiErrs.tier).toBe('heavy')
    expect(twoConsecutiveGuiErrs.escalateToMax).toBe(true)

    const explicitGuiEscalation = classifyStepComplexity({
      userText: '帮我点击保存按钮',
      step: 9,
      turnToolNames: guiTools10.slice(0, 8),
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_observe_act'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      guiEscalated: true,
    })
    expect(explicitGuiEscalation.tier).toBe('heavy')
    expect(explicitGuiEscalation.escalateToMax).toBe(true)

    // End-to-end Cordis AgentLoop check: 10 healthy GUI steps stay off heavy/max ('high' baseline, never 'xhigh'/'max').
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctx)
    const adapter = new MultiModelRoutingAdapter()
    ctx.llm.registerAdapter(['deepseek'], adapter)
    for (const toolName of ['avenlo_observe_windows', 'avenlo_observe_screen', 'avenlo_observe_act', 'browser_click', 'cua_click']) {
      ctx.tools.register(defineContentToolFixture({
        name: toolName,
        description: `GUI tool ${toolName}`,
        parameters: {},
        async execute() { return [{ type: 'text', text: 'ok' }] },
      }))
    }
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(adaptiveRouting)

    const agent = await loop.create(SessionId('adaptive-gui-10steps'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    let callIdx = 0
    const scriptTools = [
      'avenlo_observe_windows',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_click',
      'cua_click',
      'avenlo_observe_screen',
      'avenlo_observe_act',
      'browser_click',
      'cua_click',
      'avenlo_observe_screen',
    ]
    adapter.onRequest = () => {
      const nextTool = scriptTools[callIdx]
      callIdx += 1
      if (nextTool !== undefined) {
        return { kind: 'tool', name: nextTool, arguments: {} }
      }
      return { kind: 'text', text: 'completed' }
    }

    agent.followup(userMessage('帮我操作桌面软件并点一下导出'))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(11)
    for (let i = 1; i < adapter.requests.length; i += 1) {
      expect(adapter.requests[i]!.reasoningEffort).toBe('low')
    }

    // Routine GUI continuation stays 'light' (reasoningEffort='low') even when userText contains
    // engineering keywords ('优化' / '修改' / '报错'), while consecutiveGuiErrors >= 1 and avenlo_observe_ptc escalate to 'heavy'.
    expect(isGuiAutomationToolName('avenlo_observe_ptc')).toBe(false)
    for (const keywordPrompt of ['帮我点一下优化按钮', '在窗口里修改一下配置', '截图看看弹窗里的报错提示']) {
      const guiCont = classifyStepComplexity({
        userText: keywordPrompt,
        step: 3,
        turnToolNames: ['avenlo_observe_windows', 'avenlo_observe_screen'],
        turnErrorCount: 0,
        lastStepToolNames: ['avenlo_observe_screen'],
        lastStepHadError: false,
        distinctWriteTargets: 0,
      })
      expect(guiCont).toEqual({
        tier: 'light',
        escalateToMax: false,
        reason: 'routine-gui-continuation',
      })
    }

    const ptcEscalation = classifyStepComplexity({
      userText: '批量填表并校验',
      step: 2,
      turnToolNames: ['avenlo_observe_ptc'],
      turnErrorCount: 0,
      lastStepToolNames: ['avenlo_observe_ptc'],
      lastStepHadError: false,
      distinctWriteTargets: 0,
    })
    expect(ptcEscalation).toMatchObject({
      tier: 'heavy',
      reason: 'heavy-orchestration-synthesis',
    })

    // Single GUI error (consecutiveGuiErrors >= 1) escalates immediately to heavy ('xhigh'),
    // and 2nd consecutive GUI error escalates to 'max' (or 'xhigh' on 4-level fallback).
    let failGui = false
    const ctxErr = new Context()
    cleanups.push(() => ctxErr.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxErr, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctxErr)
    const errAdapter = new MultiModelRoutingAdapter()
    ctxErr.llm.registerAdapter(['deepseek'], errAdapter)
    ctxErr.tools.register(defineContentToolFixture({
      name: 'avenlo_observe_act',
      description: 'GUI act',
      parameters: {},
      async execute() {
        if (failGui) throw new Error('element not found')
        return [{ type: 'text', text: 'ok' }]
      },
    }))
    ctxErr.tools.register(defineContentToolFixture({
      name: 'avenlo_observe_ptc',
      description: 'GUI PTC',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'ptc ok' }] },
    }))
    const loopErr = await mountAgentLoopTestHarness(ctxErr)
    await ctxErr.plugin(adaptiveRouting)

    const errAgent = await loopErr.create(SessionId('adaptive-gui-err-and-light'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    let stepIdx = 0
    errAdapter.onRequest = () => {
      stepIdx += 1
      if (stepIdx === 1) {
        failGui = false
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      if (stepIdx === 2) {
        failGui = true
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      if (stepIdx === 3) {
        failGui = true
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      if (stepIdx === 4) {
        failGui = false
        return { kind: 'tool', name: 'avenlo_observe_ptc', arguments: {} }
      }
      return { kind: 'text', text: 'done' }
    }

    // Prompt has '修改' & '优化', yet step 2 (after healthy GUI step 1) MUST drop to 'low' ('light' tier),
    // step 3 (after 1st GUI error: consecutiveGuiErrors=1) MUST jump immediately to 'xhigh' ('heavy'),
    // and step 4 (after 2nd consecutive GUI error) MUST escalate to 'max'!
    errAgent.followup(userMessage('在设置窗口里修改并优化一下参数'))
    await errAgent.whenIdle()
    expect(errAdapter.requests).toHaveLength(5)
    expect(errAdapter.requests[1]?.reasoningEffort).toBe('low')
    expect(errAdapter.requests[2]?.reasoningEffort).toBe('xhigh')
    expect(errAdapter.requests[3]?.reasoningEffort).toBe('max')
    expect(errAdapter.requests[4]?.reasoningEffort).toBe('max')

    // Verify a healthy GUI step resets consecutiveGuiErrors to 0 inside AgentLoop:
    // on a fresh user turn after Turn 1's errors, step 1 fails once -> step 2 succeeds (resets consecutiveGuiErrors=0),
    // so step 3 fails again (consecutiveGuiErrors=1 -> 'xhigh') and a healthy followup resets cleanly to 'low'!
    let recoveryStep = 0
    const ctxRec = new Context()
    cleanups.push(() => ctxRec.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxRec, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctxRec)
    const recAdapter = new MultiModelRoutingAdapter()
    ctxRec.llm.registerAdapter(['deepseek'], recAdapter)
    let failRec = false
    ctxRec.tools.register(defineContentToolFixture({
      name: 'avenlo_observe_act',
      description: 'GUI act',
      parameters: {},
      async execute() {
        if (failRec) throw new Error('transient miss')
        return [{ type: 'text', text: 'ok' }]
      },
    }))
    const loopRec = await mountAgentLoopTestHarness(ctxRec)
    await ctxRec.plugin(adaptiveRouting)
    const recAgent = await loopRec.create(SessionId('adaptive-gui-reset-err'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    recAdapter.onRequest = () => {
      recoveryStep += 1
      if (recoveryStep === 1) {
        failRec = true
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      if (recoveryStep === 2) {
        failRec = false
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      if (recoveryStep === 3) {
        failRec = true
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      return { kind: 'text', text: 'recovered' }
    }
    recAgent.followup(userMessage('点击刷新按钮'))
    await recAgent.whenIdle()
    expect(recAdapter.requests).toHaveLength(4)
    expect(recAdapter.requests[1]?.reasoningEffort).toBe('xhigh') // 1st GUI error -> heavy ('xhigh')
    expect(recAdapter.requests[2]?.reasoningEffort).toBe('high') // healthy GUI step -> tier 'medium' (baseline 'high' on deepseek-flash) & consecutiveGuiErrors=0!
    // Next turn has turnErrorCount=0 & healthy followup -> returns to 'low'.
    recAdapter.onRequest = () => {
      if (recAdapter.requests.length === 5) {
        failRec = false
        return { kind: 'tool', name: 'avenlo_observe_act', arguments: {} }
      }
      return { kind: 'text', text: 'turn 2 ok' }
    }
    recAgent.followup(userMessage('继续点击完成'))
    await recAgent.whenIdle()
    expect(recAdapter.requests[5]?.reasoningEffort).toBe('low')
  })

  it('prevents non-user turn text bleed, fixes LRU/resume effort lock bugs, and wires tool-call failure streak escalation', async () => {
    // 1. Pure classifyStepComplexity: repeated tool-call failure streak escalates light prompts out of light while healthy stays light.
    const escalated = classifyStepComplexity({
      userText: '查一下 package.json 的版本号',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      toolCallFailureStreak: 2,
    })
    expect(escalated.tier).toBe('heavy')
    expect(escalated.reason).toBe('tool-call-failure-streak')

    const healthy = classifyStepComplexity({
      userText: '查一下 package.json 的版本号',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      toolCallFailureStreak: 0,
    })
    expect(healthy.tier).toBe('light')

    // 2. Non-user turn (pet/schedule/voice) MUST use its own trigger text and NEVER bleed previous human heavy prompt!
    const ctxBleed = new Context()
    cleanups.push(() => ctxBleed.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxBleed, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctxBleed)
    const bleedAdapter = new MultiModelRoutingAdapter()
    ctxBleed.llm.registerAdapter(['deepseek'], bleedAdapter)
    const bleedLoop = await mountAgentLoopTestHarness(ctxBleed)
    await ctxBleed.plugin(adaptiveRouting)

    const bleedAgent = await bleedLoop.create(SessionId('adaptive-non-user-bleed'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    // Turn 1 (human): heavy architecture/race-condition prompt -> 'max'
    bleedAgent.followup(userMessage('请排查这个并发 race condition 并给出架构重构方案'))
    await bleedAgent.whenIdle()
    expect(bleedAdapter.requests[0]?.reasoningEffort).toBe('max')

    // Turn 2 (non-user pet/schedule trigger): routine light message -> MUST NOT bleed Turn 1's architecture keywords!
    bleedAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '桌宠打个招呼，问候一下主人' }],
      source: { kind: 'schedule' },
    }))
    await bleedAgent.whenIdle()
    expect(bleedAdapter.requests[1]?.reasoningEffort).toBe('low')

    // Turn 3 (non-user schedule trigger WITH real error text): uses Turn 3's own trigger text -> 'xhigh'/'max'!
    bleedAgent.followup(createUserMessage({
      content: [{ type: 'text', text: '定时巡检发现 TypeError: boom at src/job.ts:10:2' }],
      source: { kind: 'schedule' },
    }))
    await bleedAgent.whenIdle()
    expect(bleedAdapter.requests[2]?.reasoningEffort).toBe('xhigh')

    // 3. >256-session LRU eviction with unlocked session (explicitUserEffort === null) MUST NOT false-lock
    // even when baseConfig supplies default 'high' OR prior auto-routed header 'off'!
    const ctxLru = new Context()
    cleanups.push(() => ctxLru.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxLru, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctxLru)
    const lruAdapter = new MultiModelRoutingAdapter()
    ctxLru.llm.registerAdapter(['deepseek', 'aliyun-bailian'], lruAdapter)
    const lruLoop = await mountAgentLoopTestHarness(ctxLru)
    await ctxLru.plugin(adaptiveRouting)

    const lruQwen = await lruLoop.create(SessionId('adaptive-lru-qwen'), {
      provider: 'aliyun-bailian',
      model: 'qwen-plus',
    })
    const lruQwenSel: ModelSelectionRef = {
      get current() {
        const header = lruQwen.session.requestHeader()
        if (header === undefined) return { provider: 'aliyun-bailian', model: 'qwen-plus' }
        return {
          provider: header.config.provider,
          model: header.config.model,
          ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: header.config.reasoningEffort }),
        }
      },
      assembled: undefined,
    }
    installModelSelection(lruQwen.ctx, lruQwenSel)
    const lruDeepseek = await lruLoop.create(SessionId('adaptive-lru-deepseek'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('high'),
    })

    // Turn 1: binary qwen stays pinned (undefined); 5-level deepseek routes 'low'.
    lruQwen.followup(userMessage('早安'))
    await lruQwen.whenIdle()
    expect(lruAdapter.requests[0]?.reasoningEffort).toBeUndefined()

    lruDeepseek.followup(userMessage('早安'))
    await lruDeepseek.whenIdle()
    expect(lruAdapter.requests[1]?.reasoningEffort).toBe('low')

    // Evict both sessions from the 256-entry LRU map!
    const lruEmitter: { emit(name: string, ...args: unknown[]): void } = ctxLru
    for (let i = 0; i < 270; i += 1) {
      const fakeSession = { id: SessionId(`evict-filler-${i}`), seq: 0, inheritedEventCount: 0, snapshotEvents: () => [] }
      lruEmitter.emit('session/event', fakeSession, { type: 'plan/mode', seq: 0, time: 0, data: { active: false } })
    }

    // Post-eviction Turn 2 on binary qwen: stays pinned (no off <-> high flip).
    lruQwen.followup(userMessage('帮我在 src/math.ts 里修改 clamp 函数边界'))
    await lruQwen.whenIdle()
    expect(lruAdapter.requests[2]?.reasoningEffort).toBeUndefined()

    // Post-eviction Turn 2 on deepseek (agent.options supplies 'high', prior header was auto-routed 'low'):
    // light greeting MUST STILL route to 'low' (NOT falsely locked to 'high')!
    lruDeepseek.followup(userMessage('晚安呀'))
    await lruDeepseek.whenIdle()
    expect(lruAdapter.requests[3]?.reasoningEffort).toBe('low')

    // 4. Optional ctx.get('avenloToolDeferral')?.getToolCallStats(agent) escalation + healthy recovery!
    const ctxTel = new Context()
    cleanups.push(() => ctxTel.fiber.dispose())
    await mountAgentLoopTestDependencies(ctxTel, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    })
    installModelSelectionProjection(ctxTel)
    const telAdapter = new MultiModelRoutingAdapter()
    ctxTel.llm.registerAdapter(['deepseek'], telAdapter)
    let fakeStreak = 0
    let fakeInvalidArgs = 0
    let fakeUnresolved = 0
    const telProvider: { provide(name: string, value: unknown): void } = ctxTel
    telProvider.provide('avenloToolDeferral', {
      getToolCallStats: () => ({
        totalCalls: 4,
        succeededCalls: fakeStreak === 0 ? 4 : 2,
        failedCalls: fakeStreak === 0 ? 0 : 2,
        firstTrySuccessRate: fakeStreak === 0 ? 1 : 0.5,
        selfHealedRecoveries: fakeUnresolved === 0 ? 2 : 0,
        recoveryOpportunities: 2,
        selfHealRate: fakeUnresolved === 0 ? 1 : 0,
        consecutiveSchemaOrUnknownErrors: fakeStreak,
        unresolvedRecoveryCount: fakeUnresolved,
        byErrorKind: {
          malformed_json: 0,
          unknown_tool: 0,
          deferred_auto_activated: 0,
          invalid_args: fakeInvalidArgs,
          domain_error: 0,
          aborted: 0,
        },
        topFailingTools: [],
      }),
    })
    const telLoop = await mountAgentLoopTestHarness(ctxTel)
    await ctxTel.plugin(adaptiveRouting)

    const telAgent = await telLoop.create(SessionId('adaptive-telemetry-esc'), {
      provider: 'deepseek',
      model: 'deepseek-flash',
    })
    // Healthy turn -> 'low'
    telAgent.followup(userMessage('查一下 package.json 的版本号'))
    await telAgent.whenIdle()
    expect(telAdapter.requests[0]?.reasoningEffort).toBe('low')

    // Active consecutive invalid_args streak >= 2 -> escalates out of light to 'xhigh'!
    fakeStreak = 2
    fakeInvalidArgs = 2
    fakeUnresolved = 1
    telAgent.followup(userMessage('查一下 package.json 的版本号'))
    await telAgent.whenIdle()
    expect(telAdapter.requests[1]?.reasoningEffort).toBe('xhigh')

    // After recovery (streak resets to 0) -> returns to 'low'!
    fakeStreak = 0
    fakeUnresolved = 0
    telAgent.followup(userMessage('查一下 package.json 的版本号'))
    await telAgent.whenIdle()
    expect(telAdapter.requests[2]?.reasoningEffort).toBe('low')

    // Single unrecovered schema/arg failure (streak = 1) lifts light lookup to medium ('high' baseline).
    expect(classifyStepComplexity({
      userText: '查一下 package.json 的版本号',
      step: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      lastStepToolNames: [],
      lastStepHadError: false,
      distinctWriteTargets: 0,
      toolCallFailureStreak: 1,
    })).toMatchObject({ tier: 'medium', reason: 'tool-call-recovery-pressure' })
  })

  it('preserves a same-route pre-commit explicit pending effort while still unlocking default efforts', async () => {
    const baseCtx = new Context()
    cleanups.push(() => baseCtx.fiber.dispose())
    let pending: { provider: string; model: string; reasoningEffort?: string; effortSource?: string } | null = null
    const projState = {
      route: { provider: 'deepseek', model: 'deepseek-flash' },
      explicitUserEffort: null,
      explicitRoute: null,
      lastDefaultEffort: 'medium',
      lastHeaderRoute: null,
      lastHeaderEffort: null,
      lastUserText: '',
      activeTurn: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      currentStepToolNames: [],
      currentStepHadError: false,
      lastStepToolNames: [],
      lastStepHadError: false,
      writeTargets: [],
      healthyGuiStepCount: 0,
      consecutiveGuiErrors: 0,
    }
    const stubSession = {
      id: SessionId('adaptive-pending-explicit'),
      header: { origin: 'root' as const },
      requestHeader: () => undefined,
    }
    const stubAgent = { id: stubSession.id, status: 'running', session: stubSession, ctx: baseCtx }
    const rootsList = [stubAgent]
    const mutableCtx: { provide(name: string, value: unknown): void } = baseCtx
    mutableCtx.provide('llm', {
      resolveModelInfo: async () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        reasoning: {
          defaultEffort: ReasoningEffortId('medium'),
          efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }],
        },
      }),
    })
    mutableCtx.provide('agents', { roots: () => rootsList })
    mutableCtx.provide('sessionProjections', {
      register: () => () => {},
      stateOf: (_s: unknown, key: string) => {
        if (key === 'avenloAdaptiveRouting') return projState
        if (key === 'modelSelection') return { lastUsed: null, pending }
        return undefined
      },
    })
    await baseCtx.plugin(adaptiveRouting)

    const runReq = (reasoningEffort: string) => runAgentRequest(baseCtx, stubAgent, reasoningEffort)

    // Same-route pre-commit explicit selection ('xhigh') overrides earlier default ('medium') and stays locked.
    pending = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'xhigh' }
    await expect(runReq('xhigh')).resolves.toMatchObject({ reasoningEffort: 'xhigh' })

    // Explicit effortSource: 'explicit' stays locked even when matching previous default effort.
    pending = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'explicit' }
    await expect(runReq('medium')).resolves.toMatchObject({ reasoningEffort: 'medium' })

    // Explicit effortSource: 'default' unlocks routing.
    pending = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high', effortSource: 'default' }
    await expect(runReq('high')).resolves.toMatchObject({ reasoningEffort: 'low' })

    // Stripped effortSource matching lastDefaultEffort ('medium') stays unlocked (test on a fresh session to avoid prior baseline).
    projState.lastDefaultEffort = 'medium'
    const freshSession = {
      id: SessionId('adaptive-pending-stripped-default'),
      header: { origin: 'root' as const },
      requestHeader: () => undefined,
    }
    const freshAgent = { id: freshSession.id, status: 'running', session: freshSession, ctx: baseCtx }
    rootsList.push(freshAgent)
    pending = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' }
    await expect(baseCtx.serial('agent/request', {
      agent: freshAgent as never,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('medium'),
      messages: [],
    }))).resolves.toMatchObject({ reasoningEffort: 'low' })
  })

  it('retains effortSource through the real modelSelectionProjection reducer across reload while keeping wire view clean', async () => {
    expect(modelSelectionProjection.stateVersion).toBe(3)
    const roundTrip = (state: ReturnType<typeof modelSelectionProjection.apply>) => {
      const parsed: unknown = JSON.parse(JSON.stringify(state))
      return modelSelectionProjection.stateSchema.parse(parsed)
    }

    let msState: ReturnType<typeof modelSelectionProjection.apply> = modelSelectionProjection.init()
    msState = modelSelectionProjection.apply(msState, {
      type: 'model/selection',
      seq: SessionSeq(0),
      time: 1,
      data: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'default' },
    })
    msState = roundTrip(msState)
    expect(msState.pending).toEqual({
      provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'default',
    })
    expect(modelSelectionProjection.wire.view(msState)).toEqual({
      lastUsed: null,
      next: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' },
    })

    const baseCtx = new Context()
    cleanups.push(() => baseCtx.fiber.dispose())
    const projState = {
      route: { provider: 'deepseek', model: 'deepseek-flash' },
      explicitUserEffort: null,
      explicitRoute: null,
      lastDefaultEffort: null as string | null,
      lastHeaderRoute: null,
      lastHeaderEffort: null,
      lastUserText: '',
      activeTurn: 1,
      turnToolNames: [],
      turnErrorCount: 0,
      currentStepToolNames: [],
      currentStepHadError: false,
      lastStepToolNames: [],
      lastStepHadError: false,
      writeTargets: [],
      healthyGuiStepCount: 0,
      consecutiveGuiErrors: 0,
    }
    const stubSession = {
      id: SessionId('adaptive-real-projection-default'),
      header: { origin: 'root' as const },
      requestHeader: () => undefined,
    }
    const stubAgent = { id: stubSession.id, status: 'running', session: stubSession, ctx: baseCtx }
    const mutableCtx: { provide(name: string, value: unknown): void } = baseCtx
    mutableCtx.provide('llm', {
      resolveModelInfo: async () => ({
        provider: 'deepseek',
        model: 'deepseek-flash',
        reasoning: {
          defaultEffort: ReasoningEffortId('medium'),
          efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }],
        },
      }),
    })
    mutableCtx.provide('agents', { roots: () => [stubAgent] })
    mutableCtx.provide('sessionProjections', {
      register: () => () => {},
      stateOf: (_s: unknown, key: string) => {
        if (key === 'avenloAdaptiveRouting') return projState
        if (key === 'modelSelection') return msState
        return undefined
      },
    })
    await baseCtx.plugin(adaptiveRouting)

    // Stale default pending MUST stay unlocked even after reload when lastDefaultEffort is null.
    await expect(runAgentRequest(baseCtx, stubAgent, 'medium')).resolves.toMatchObject({ reasoningEffort: 'low' })

    // Flipping effortSource from 'default' to 'explicit' on the SAME route & effort MUST update pending and lock routing.
    msState = modelSelectionProjection.apply(msState, {
      type: 'model/selection',
      seq: SessionSeq(1),
      time: 2,
      data: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'explicit' },
    })
    msState = roundTrip(msState)
    expect(msState.pending).toEqual({
      provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'explicit',
    })
    projState.lastDefaultEffort = 'medium'
    await expect(runAgentRequest(baseCtx, stubAgent, 'medium')).resolves.toMatchObject({ reasoningEffort: 'medium' })

    // Matching request/header clears pending, records adapter default effortSource in lastUsed, and keeps wire view clean.
    msState = modelSelectionProjection.apply(msState, {
      type: 'request/header',
      seq: SessionSeq(2),
      time: 3,
      data: {
        reason: 'initial',
        header: {
          config: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('medium') },
          adapterDefaults: { reasoningEffort: true },
        },
      },
    })
    msState = roundTrip(msState)
    expect(msState.pending).toBeNull()
    expect(msState.lastUsed).toEqual({
      provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium', effortSource: 'default',
    })
    expect(modelSelectionProjection.wire.view(msState)).toEqual({
      lastUsed: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' },
      next: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'medium' },
    })
  })
})
