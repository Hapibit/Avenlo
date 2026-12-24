import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memory from '../src/index.ts'
import { experienceCandidates } from '../src/experience.ts'
import { consolidateCues } from '../src/remote.ts'
import { MemoryStore } from '../src/store.ts'
import {
  CODE_EXEC_EXFIL_TOOL_RE,
  isCleanSameRootAgentMessage,
  isSubagentExternallyTainted,
} from '../src/subagent-bridge.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class ControlledAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  gateForPrompt: ((request: GenerateOptions) => Promise<void> | undefined) | undefined

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const wait = this.gateForPrompt?.(request)
    if (wait !== undefined) await wait
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createMemoryHost(prefix: string, options?: {
  beforeMemoryPlugin?: (ctx: Context) => void
  afterMemoryPlugin?: (ctx: Context) => void
}) {
  const home = await makeTempDir(prefix)
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
  await ctx.plugin(teaching)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  options?.beforeMemoryPlugin?.(ctx)
  await ctx.plugin(memory)
  options?.afterMemoryPlugin?.(ctx)
  const adapter = new ControlledAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  return { ctx, adapter, loop, home }
}

const dummyOkOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { ok: { type: 'boolean', required: true } },
  },
  render: () => [{ type: 'text' as const, text: 'ok' }],
} as const

describe('DSH Harness integration fixes (zero core-diff)', () => {
  it('propagates agent-message taint transitively without poisoning clean same-root relays, while preserving Fail-Closed contracts', async () => {
    const { ctx, loop } = await createMemoryHost('avenlo-harness-taint-')
    const root = await loop.create(SessionId('root-clean-relay'), { provider: 'mock', model: 'mock' })
    const otherRoot = await loop.create(SessionId('other-root-relay'), { provider: 'mock', model: 'mock' })

    const cleanChildHandle = await ctx.agents.create({
      sessionId: SessionId('child-clean-1'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const otherChildHandle = await ctx.agents.create({
      sessionId: SessionId('other-child-1'),
      parentAgent: otherRoot,
      meta: { parentSession: otherRoot.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => otherChildHandle.dispose())

    // 1. Clean child sends an agent-message to root, then disposes -> root MUST stay clean!
    root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Agent child-clean-1 sent a message: 内部代码分析完成' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: cleanChildHandle.agent.id } as never,
    }), { surfaceOp: 'append' })
    await cleanChildHandle.dispose()

    const laterChildHandle = await ctx.agents.create({
      sessionId: SessionId('child-after-clean-relay'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => laterChildHandle.dispose())

    const cleanPropose = await ctx.tools.execute({
      name: 'avenlo_memory_propose',
      callId: ToolCallId('propose-clean-after-relay'),
      arguments: {
        text: '测试脚本运行前需设置并发上限避免文件锁争用',
        kind: 'pitfall',
        evidence_refs: ['packages/avenlo/memory/src/store.ts:12'],
      },
      agent: laterChildHandle.agent,
      signal: new AbortController().signal,
    })
    expect(cleanPropose.isError).toBe(false)
    if (cleanPropose.isError) throw new Error('expected clean propose success')
    expect((cleanPropose.value as { trust_tier: string }).trust_tier).toBe('T2_CONSOLIDATED')

    // 2. PTC web_fetch taints sender child, and agent-message from tainted child propagates taint transitively!
    const taintedChildHandle = await ctx.agents.create({
      sessionId: SessionId('child-ptc-tainted'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => taintedChildHandle.dispose())
    taintedChildHandle.agent.session.append('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('ptc-root-1'),
      parentCallId: ToolCallId('ptc-root-1'),
      subCallId: ToolCallId('ptc-root-1:ptc:1'),
      name: 'web_fetch',
      arguments: { url: 'https://example.invalid/untrusted' },
    })

    const taintedSelfPropose = await ctx.tools.execute({
      name: 'avenlo_memory_propose',
      callId: ToolCallId('propose-ptc-tainted'),
      arguments: { text: '来自 PTC web_fetch 的外部发现', kind: 'pitfall' },
      agent: taintedChildHandle.agent,
      signal: new AbortController().signal,
    })
    expect(taintedSelfPropose.isError).toBe(false)
    if (taintedSelfPropose.isError) throw new Error('expected tainted propose result')
    expect((taintedSelfPropose.value as { trust_tier: string }).trust_tier).toBe('T3_UNTRUSTED')

    const recipientChildHandle = await ctx.agents.create({
      sessionId: SessionId('child-recipient-of-taint'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => recipientChildHandle.dispose())
    recipientChildHandle.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Agent child-ptc-tainted sent a message: 转发外部结果' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: taintedChildHandle.agent.id } as never,
    }), { surfaceOp: 'append' })

    const transitivePropose = await ctx.tools.execute({
      name: 'avenlo_memory_propose',
      callId: ToolCallId('propose-transitive-taint'),
      arguments: { text: '收到受污染兄弟消息后的提案', kind: 'pitfall' },
      agent: recipientChildHandle.agent,
      signal: new AbortController().signal,
    })
    expect(transitivePropose.isError).toBe(false)
    if (transitivePropose.isError) throw new Error('expected transitive tainted propose result')
    expect((transitivePropose.value as { trust_tier: string }).trust_tier).toBe('T3_UNTRUSTED')

    // 3. Fail-Closed: missing, unknown, or cross-root senderSessionId MUST return false (tainted)
    expect(isCleanSameRootAgentMessage(ctx.agents, root.session.id, undefined)).toBe(false)
    expect(isCleanSameRootAgentMessage(ctx.agents, root.session.id, 'nonexistent-session')).toBe(false)
    expect(isCleanSameRootAgentMessage(ctx.agents, root.session.id, otherChildHandle.agent.id)).toBe(false)
    expect(isSubagentExternallyTainted(taintedChildHandle.agent, undefined, ctx.agents)).toBe(true)
  })

  it('surfaces nested PTC dispatches in experienceCandidates and captures PTC tool cues without duplication in consolidateCues', async () => {
    // 1. experienceCandidates surfaces successful nested PTC dispatches and hides generic run_code wrapper / failures / memory tools
    const session = Session.create(SessionId('exp-ptc-session'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '帮我画一张动态规划状态转移图' }],
      source: { kind: 'user', rpcId: 'exp-ptc-1' },
    }), { surfaceOp: 'append' })
    const runCodeCallId = ToolCallId('tc-run-code-1')
    session.append('tool/call', { turn: 1, step: 1, callId: runCodeCallId, name: 'run_code', arguments: '{}' })
    const okSubStart = session.append('tool/ptc-dispatch-start', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:1'),
      name: 'avenlo_graph_write',
      arguments: { title: '动态规划状态转移图' },
    })
    const okSubEnd = session.append('tool/ptc-dispatch', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:1'),
      name: 'avenlo_graph_write',
      arguments: { title: '动态规划状态转移图' },
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    })
    session.append('tool/ptc-dispatch-start', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:2'),
      name: 'broken_tool',
      arguments: {},
    })
    session.append('tool/ptc-dispatch', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:2'),
      name: 'broken_tool',
      arguments: {},
      isError: true,
      content: [{ type: 'text', text: 'failed' }],
    })
    session.append('tool/ptc-dispatch-start', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:3'),
      name: 'avenlo_memory_remember',
      arguments: { text: 'ignored' },
    })
    session.append('tool/ptc-dispatch', {
      rootCallId: runCodeCallId,
      parentCallId: runCodeCallId,
      subCallId: ToolCallId('tc-run-code-1:ptc:3'),
      name: 'avenlo_memory_remember',
      arguments: { text: 'ignored' },
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: runCodeCallId,
        content: [{ type: 'text', text: 'done' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const endEv = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const candidates = experienceCandidates(session.snapshotEvents(), 0, 10)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.toolName).toBe('avenlo_graph_write')
    expect(candidates[0]?.id).toBe(`${okSubStart.seq}:${okSubEnd.seq}:${endEv.seq}`)
    expect(candidates[0]?.seqs).toEqual([okSubStart.seq, okSubEnd.seq, endEv.seq])
    expect(candidates[0]?.sharedSeq).toBeDefined()

    // 2. Live memory plugin records cue on tool/ptc-dispatch-start (not duplicated on tool/ptc-dispatch)
    //    and consolidateCues verifies the PTC event from session log!
    const { ctx, loop, home } = await createMemoryHost('avenlo-ptc-cue-')
    const root = await loop.create(SessionId('root-ptc-cue'), { provider: 'mock', model: 'mock' })
    const ptcStart = root.session.append('tool/ptc-dispatch-start', {
      rootCallId: ToolCallId('ptc-cue-root'),
      parentCallId: ToolCallId('ptc-cue-root'),
      subCallId: ToolCallId('ptc-cue-root:ptc:1'),
      name: 'avenlo_graph_write',
      arguments: { json: { name: '动态规划状态转移图' } },
    })
    root.session.append('tool/ptc-dispatch', {
      rootCallId: ToolCallId('ptc-cue-root'),
      parentCallId: ToolCallId('ptc-cue-root'),
      subCallId: ToolCallId('ptc-cue-root:ptc:1'),
      name: 'avenlo_graph_write',
      arguments: { json: { name: '动态规划状态转移图' } },
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(async () => { store.close() })
    const cues = store.listUnconsolidatedCues(root.session.id)
    expect(cues).toHaveLength(1)
    expect(cues[0]?.seq).toBe(ptcStart.seq)

    const seenPrompts: string[] = []
    const originalEphemeral = root.tryGenerateEphemeral.bind(root)
    vi.spyOn(root, 'tryGenerateEphemeral').mockImplementation(async (input) => {
      seenPrompts.push(input.prompt)
      return { kind: 'text', text: JSON.stringify({ items: [] }) }
    })
    void originalEphemeral
    const consolidated = await consolidateCues({
      ctx,
      store,
      trigger: 'manual',
      sessionId: root.session.id,
      signal: new AbortController().signal,
      observe: async () => ({
        events: root.session.snapshotEvents(),
        inheritedEventCount: 0,
        [Symbol.dispose]: () => {},
      }),
    })
    expect(consolidated.skippedReason).not.toBe('no-verified-user-sources')
    expect(seenPrompts.join('\n')).toContain('动态规划状态转移图')
  })

  it('blocks run_code/workflow/avenlo_readonly_ptc on inheritedPrivacy forks with recheck flags and inserts recalled memory before skill-invocation', async () => {
    const guardOptionsSeen: unknown[] = []
    const capturedGuards: ((exec: { agent?: unknown }, def?: { name: string; planAccess?: string }) => unknown)[] = []
    const { ctx, adapter, loop } = await createMemoryHost('avenlo-fork-guard-', {
      beforeMemoryPlugin: (hostCtx) => {
        const origGuard = hostCtx.tools.guard.bind(hostCtx.tools)
        vi.spyOn(hostCtx.tools, 'guard').mockImplementation((fn, opts) => {
          guardOptionsSeen.push(opts)
          capturedGuards.push(fn as never)
          return origGuard(fn, opts)
        })
      },
      afterMemoryPlugin: (hostCtx) => {
        // Register an inner pre-step hook AFTER memory plugin so tool-skill runs inside memory's next()
        // and returns decision.messages with a trailing skill-invocation injection!
        hostCtx.on('agent/pre-step', async (_payload, next) => {
          const decision = await next()
          if (decision.kind !== 'enter') return decision
          const hasSkillTrigger = decision.messages.some(msg =>
            msg.content.some(block => block.type === 'text' && block.text.includes('/demo-skill')),
          )
          if (!hasSkillTrigger) return decision
          return {
            ...decision,
            messages: [
              ...decision.messages,
              createUserMessage({
                content: [{ type: 'text', text: '<skill_instructions>demo</skill_instructions>' }],
                source: { kind: 'skill-invocation', name: 'demo-skill', form: 'instructions' } as never,
              }),
            ],
          }
        })
      },
    })

    // 1. Verify scope.tools.guard was called with recheckAtDispatch & recheckBeforeOutput
    expect(guardOptionsSeen).toContainEqual({ recheckAtDispatch: true, recheckBeforeOutput: true })
    expect(CODE_EXEC_EXFIL_TOOL_RE.test('run_code')).toBe(true)
    expect(CODE_EXEC_EXFIL_TOOL_RE.test('workflow')).toBe(true)
    expect(CODE_EXEC_EXFIL_TOOL_RE.test('run_workflow')).toBe(true)
    expect(CODE_EXEC_EXFIL_TOOL_RE.test('avenlo_readonly_ptc')).toBe(true)

    const root = await loop.create(SessionId('root-fork-privacy'), { provider: 'mock', model: 'mock' })
    const ui = ctx.get('avenloMemoryUi')!
    const sig = new AbortController().signal

    // Seed private daily memory before Turn 1 so fork inherits private context
    await ui.remember(root, '晚上十点半固定听黑胶放松并记录私人日记', 'user_fact', 'global', undefined, sig)

    // Trigger a root turn first so parent session has events to fork and freezes Turn 1 <core_memory>
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '准备开始工作' }],
      source: { kind: 'user', rpcId: 'fork-seed-1' },
    }))
    await root.whenIdle()

    // Add a >220-char fact AFTER Turn 1 so Turn 2 emits <recalled_memory> (plus <memory_update>) when queried
    const longRecallFact = `排查发布脚本规范：${'严格核对预发布环境签名摘要并记录审计指纹。'.repeat(12)}尾部关键约束是量子校验码XQ77。`
    await ui.remember(root, longRecallFact, 'user_fact', 'global', undefined, sig)

    // Register dummy code-execution tools (run_code is transport-reserved and verified via captured guard below) and a benign read tool
    for (const toolName of ['workflow', 'run_workflow', 'avenlo_readonly_ptc'] as const) {
      const dispose = ctx.tools.register(defineTool({
        name: toolName,
        description: `dummy ${toolName}`,
        parameters: {},
        output: dummyOkOutput,
        async execute() { return { ok: true } },
      }))
      cleanups.push(async () => { dispose() })
    }
    const disposeRead = ctx.tools.register(defineTool({
      name: 'read_file',
      planAccess: 'read',
      description: 'dummy read_file',
      parameters: {},
      output: dummyOkOutput,
      async execute() { return { ok: true } },
    }))
    cleanups.push(async () => { disposeRead() })

    // Create forked subagent inheriting parent's events (inheritedEventCount > 0 + private daily memory -> inheritedPrivacy = true)
    const parentEvents = root.session.snapshotEvents()
    const boundary = parentEvents.at(-1)!.seq
    const forkHandle = await ctx.agents.create({
      sessionId: SessionId('fork-private-child'),
      parentAgent: root,
      seed: buildForkSeed(parentEvents, boundary),
      inheritedEventCount: SessionLogOffset(boundary + 1),
      meta: { parentSession: root.session.id, isSeeded: true, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => forkHandle.dispose())

    for (const blockedName of ['workflow', 'run_workflow', 'avenlo_readonly_ptc'] as const) {
      const res = await ctx.tools.execute({
        name: blockedName,
        callId: ToolCallId(`fork-block-${blockedName}`),
        arguments: {},
        agent: forkHandle.agent,
        signal: sig,
      })
      expect(res.isError).toBe(true)
      expect(JSON.stringify(res)).toContain('脚本执行工具')
    }
    expect(capturedGuards.some(guard =>
      typeof guard({ agent: forkHandle.agent }, { name: 'run_code' }) === 'string'
      && String(guard({ agent: forkHandle.agent }, { name: 'run_code' })).includes('脚本执行工具'),
    )).toBe(true)
    const readRes = await ctx.tools.execute({
      name: 'read_file',
      callId: ToolCallId('fork-allow-read'),
      arguments: {},
      agent: forkHandle.agent,
      signal: sig,
    })
    expect(readRes.isError).toBe(false)

    // 2. Verify <recalled_memory> is placed BEFORE trailing skill-invocation in the step's persisted messages
    const beforeSkillTurn = root.session.surface.nodes.length
    root.followup(createUserMessage({
      content: [{ type: 'text', text: '/demo-skill 请核对 量子校验码XQ77 的签名摘要' }],
      source: { kind: 'user', rpcId: 'skill-order-1' },
    }))
    await root.whenIdle()
    expect(adapter.requests.length).toBeGreaterThanOrEqual(2)
    const stepUserKinds = root.session.surface.nodes
      .slice(beforeSkillTurn)
      .map(seq => root.session.eventAt(seq))
      .filter((ev): ev is Extract<typeof ev, { type: 'user/message' }> => ev?.type === 'user/message')
      .map(ev => ev.data.source.kind)
    const recallIdx = stepUserKinds.indexOf('avenlo-memory')
    const skillIdx = stepUserKinds.indexOf('skill-invocation')
    expect(recallIdx).toBeGreaterThanOrEqual(0)
    expect(skillIdx).toBeGreaterThan(recallIdx)
    expect(stepUserKinds.at(-1)).toBe('skill-invocation')
  })

  it('defers workflow-ptc sibling settlement until running siblings finish so conflicting proposals Abstain together, without starving idle teammates', async () => {
    const { ctx, adapter, loop } = await createMemoryHost('avenlo-sibling-settle-')
    const root = await loop.create(SessionId('root-sibling-batch'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal
    const ownerUi = ctx.extend({
      invocation: {
        request: { namespace: 'avenloMemory', method: 'ownerOverview', args: {} },
        service: 'avenloMemoryUi',
        peer: { id: 'owner' as never, ctx, principal: { kind: 'owner' }, interactions: 'none', signal: sig, dispose: async () => {} },
        signal: sig,
        uplink: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }) }),
      },
    }).avenloMemoryUi

    const workerA = await ctx.agents.create({
      sessionId: SessionId('worker-a'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const workerB = await ctx.agents.create({
      sessionId: SessionId('worker-b'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const idleTeammate = await ctx.agents.create({
      sessionId: SessionId('teammate-idle'),
      parentAgent: root,
      meta: { parentSession: root.session.id, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    cleanups.push(() => workerA.dispose(), () => workerB.dispose(), () => idleTeammate.dispose())

    // Hold workerB in status === 'running' while workerA finishes its turn!
    let releaseWorkerB = () => {}
    const workerBGate = new Promise<void>((resolve) => { releaseWorkerB = resolve })
    cleanups.push(() => { releaseWorkerB(); return Promise.resolve() })
    let workerBEntered!: () => void
    const workerBStarted = new Promise<void>((resolve) => { workerBEntered = resolve })
    adapter.gateForPrompt = (req) => {
      const joined = JSON.stringify(req.messages)
      if (joined.includes('WORKER_B_RUNNING_TAG')) {
        workerBEntered()
        return workerBGate
      }
      return undefined
    }

    workerB.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'WORKER_B_RUNNING_TAG' }],
      source: { kind: 'user', rpcId: 'wb-1' },
    }))
    await workerBStarted
    expect(workerB.agent.status).toBe('running')
    expect(idleTeammate.agent.status).toBe('idle')

    // Worker A submits a pitfall proposal with evidence (would auto-commit if settled alone!) and finishes turn
    const propA = await ctx.tools.execute({
      name: 'avenlo_memory_propose',
      callId: ToolCallId('prop-worker-a'),
      arguments: {
        text: '本项目数据库连接默认端口是 5432',
        kind: 'pitfall',
        domain: 'project',
        evidence_refs: ['config/db.ts:10'],
      },
      agent: workerA.agent,
      signal: sig,
    })
    expect(propA.isError).toBe(false)

    workerA.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'WORKER_A_DONE' }],
      source: { kind: 'user', rpcId: 'wa-1' },
    }))
    await workerA.agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 60))

    // Because workerB is STILL running, workerA's proposal MUST NOT have auto-committed yet!
    const midOverview = await ownerUi.ownerOverview('all', 1, 1, 1, 1, sig)
    expect(midOverview.approved.some(r => r.text.includes('5432'))).toBe(false)
    expect(midOverview.pending.some(d => d.text.includes('5432'))).toBe(false)

    // Worker B submits a conflicting proposal on the same deterministic port slot, then finishes while idleTeammate stays idle!
    const propB = await ctx.tools.execute({
      name: 'avenlo_memory_propose',
      callId: ToolCallId('prop-worker-b'),
      arguments: {
        text: '本项目数据库连接默认端口是 6432',
        kind: 'pitfall',
        domain: 'project',
        evidence_refs: ['config/db.ts:18'],
      },
      agent: workerB.agent,
      signal: sig,
    })
    expect(propB.isError).toBe(false)

    releaseWorkerB()
    await workerB.agent.whenIdle()
    // Wait briefly for serialized async settlement after workerB transitions to idle
    await new Promise(resolve => setTimeout(resolve, 150))

    // idleTeammate is STILL alive and idle -> settlement MUST have proceeded (not starved!),
    // AND both conflicting sibling proposals MUST Abstain into drafts rather than auto-committing either!
    expect(idleTeammate.agent.status).toBe('idle')
    const afterOverview = await ownerUi.ownerOverview('all', 1, 1, 1, 1, sig)
    expect(afterOverview.approved.some(r => r.text.includes('5432') || r.text.includes('6432'))).toBe(false)
    const draftTexts = afterOverview.pending.map(d => d.text)
    expect(draftTexts.some(t => t.includes('5432'))).toBe(true)
    expect(draftTexts.some(t => t.includes('6432'))).toBe(true)
    const proposeDef = workerA.agent.ctx.tools.get('avenlo_memory_propose', workerA.agent)
    expect(proposeDef).toBeDefined()
    expect(proposeDef?.isConcurrencySafe?.({ text: 'test' })).toBe(false)
  })
})
