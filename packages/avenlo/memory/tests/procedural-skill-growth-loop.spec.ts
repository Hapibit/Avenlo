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
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolErrorInfo } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs } from '../src/core-db.ts'
import { classifyUserCue } from '../src/cues.ts'
import { parseProceduralSkillSpec } from '../src/durable.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import {
  buildAutonomousRecoveryProposal,
  distillProceduralSkill,
  experienceCandidates,
} from '../src/experience.ts'
import { evaluateAndSettleTurnAdoptionFeedback } from '../src/index-prestep-helpers.ts'
import { consolidateCues } from '../src/remote.ts'
import { CausalOutcomeTracker, computeAdoptedMemoryIds } from '../src/retrieval-harness.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void> | void)[] = []
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const fn of cleanups.splice(0).reverse()) await fn()
  closeAllCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    closeRuntimeDb(dir)
    closeEpisodicTimelineDb(dir)
    closeStoreBudgetLedger(dir)
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-w3-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

class CapturingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly responses: (string | { readonly toolName: string; readonly args: Record<string, unknown> })[] = []

  queueText(...texts: string[]): void {
    this.responses.push(...texts)
  }

  queueToolCall(toolName: string, args: Record<string, unknown>): void {
    this.responses.push({ toolName, args })
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const next = this.responses.shift() ?? '已完成处理并确认无误。'
    if (typeof next !== 'string') {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`w3-call-${String(this.requests.length)}`),
          name: next.toolName,
          arguments: JSON.stringify(next.args),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: next } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeRecoveryEvents(params: {
  readonly turn: number
  readonly failedTool: string
  readonly recoveredTool: string
  readonly errorObj?: ToolErrorInfo
  readonly errorText?: string
  readonly seqOffset?: number
  readonly ptc?: boolean
}): SessionEvent[] {
  const base = params.seqOffset ?? 0
  const time = 1_767_000_000_000 + base * 1000
  const failCallId = ToolCallId(`fail-${String(base)}`)
  const okCallId = ToolCallId(`ok-${String(base)}`)
  const parentId = ToolCallId(`parent-${String(base)}`)
  const events: SessionEvent[] = [
    { seq: SessionSeq(base + 0), time, type: 'turn/start', data: { turn: params.turn } },
    {
      seq: SessionSeq(base + 1),
      time,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({
        source: { kind: 'user', rpcId: `rpc-${String(base)}` },
        content: [{ type: 'text', text: '帮我定位并修复构建脚本错误' }],
      }),
    },
  ]
  if (params.ptc === true) {
    events.push(
      {
        seq: SessionSeq(base + 2),
        time,
        type: 'tool/ptc-dispatch-start',
        data: { rootCallId: parentId, parentCallId: parentId, subCallId: failCallId, name: params.failedTool, arguments: {} },
      },
      {
        seq: SessionSeq(base + 3),
        time,
        type: 'tool/ptc-dispatch',
        data: {
          rootCallId: parentId,
          parentCallId: parentId,
          subCallId: failCallId,
          name: params.failedTool,
          arguments: {},
          content: [{ type: 'text', text: params.errorText ?? 'dispatch failed' }],
          isError: true,
          ...(params.errorObj !== undefined ? { error: params.errorObj } : {}),
        },
      },
      {
        seq: SessionSeq(base + 4),
        time,
        type: 'tool/ptc-dispatch-start',
        data: { rootCallId: parentId, parentCallId: parentId, subCallId: okCallId, name: params.recoveredTool, arguments: {} },
      },
      {
        seq: SessionSeq(base + 5),
        time,
        type: 'tool/ptc-dispatch',
        data: {
          rootCallId: parentId,
          parentCallId: parentId,
          subCallId: okCallId,
          name: params.recoveredTool,
          arguments: {},
          content: [{ type: 'text', text: 'do-not-retain-ok-body' }],
          isError: false,
        },
      },
    )
  } else {
    events.push(
      {
        seq: SessionSeq(base + 2),
        time,
        type: 'tool/call',
        data: { turn: params.turn, step: 1, callId: failCallId, name: params.failedTool, arguments: '{}' },
      },
      {
        seq: SessionSeq(base + 3),
        time,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: params.turn,
          step: 1,
          message: createToolResultMessage({
            callId: failCallId,
            content: [{ type: 'text', text: params.errorText ?? 'ENOENT: missing config file' }],
            isError: true,
          }),
          ...(params.errorObj !== undefined ? { error: params.errorObj } : {}),
        },
      },
      {
        seq: SessionSeq(base + 4),
        time,
        type: 'tool/call',
        data: { turn: params.turn, step: 2, callId: okCallId, name: params.recoveredTool, arguments: '{}' },
      },
      {
        seq: SessionSeq(base + 5),
        time,
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn: params.turn,
          step: 2,
          message: createToolResultMessage({
            callId: okCallId,
            content: [{ type: 'text', text: 'do-not-retain-ok-body' }],
            isError: false,
          }),
        },
      },
    )
  }
  events.push({ seq: SessionSeq(base + 6), time, type: 'turn/end', data: { turn: params.turn, reason: { kind: 'completed' } } })
  return events
}

describe('Wave 3: Empirical Procedural Skill Growth Loop & KB Anti-Echo', () => {
  it('1. extracts bounded sanitized failureSummary from tool/result & tool/ptc-dispatch, rejects secrets/dumps, and enriches distillContrastiveStrategy + distillProceduralSkill', () => {
    // 1a. Standard tool/result structured error code + reason
    const stdEvents = makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorObj: { name: 'ToolError', code: 'ENOENT', reason: 'config.yaml not found in workspace' },
      errorText: 'ENOENT: config.yaml not found',
    })
    const stdCandidates = experienceCandidates(stdEvents, 0, 10)
    expect(stdCandidates).toHaveLength(1)
    expect(stdCandidates[0]?.failureSummary).toBe('ENOENT: config.yaml not found in workspace')
    expect((stdCandidates[0]?.failureSummary ?? '').length).toBeLessThanOrEqual(96)
    expect(JSON.stringify(stdCandidates)).not.toContain('do-not-retain-ok-body')

    // 1b. distillProceduralSkill incorporates failureSummary in goal, steps, and pitfallCues
    const skill = distillProceduralSkill(stdCandidates[0]!)
    expect(skill?.outcome).toBe('failure_recovery')
    expect(skill?.goal).toContain('ENOENT')
    expect(skill?.steps[0]).toContain('ENOENT')
    expect(skill?.pitfallCues?.[0]).toContain('ENOENT')

    // 1c. buildAutonomousRecoveryProposal forwards failureSummary into distillContrastiveStrategy (no dead candidate.detail)
    const view = { sessionId: SessionId('s-w3-exp'), workspaceId: WorkspaceId('ws-w3-exp') }
    const planned = buildAutonomousRecoveryProposal({
      candidate: stdCandidates[0]!,
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(planned).toBeDefined()
    expect(planned?.proposal.text).toContain('ENOENT')
    expect(planned?.proposal.proceduralSkill?.goal).toContain('ENOENT')
    expect(planned?.proposal.proceduralSkill?.pitfallCues?.[0]).toContain('ENOENT')

    // 1d. tool/ptc-dispatch structured error extraction
    const ptcEvents = makeRecoveryEvents({
      turn: 1,
      failedTool: 'bash',
      recoveredTool: 'grep',
      errorObj: { name: 'TimeoutError', code: 'TIMEOUT', reason: 'sub-call timed out after 15s' },
      ptc: true,
    })
    const ptcCandidates = experienceCandidates(ptcEvents, 0, 10)
    expect(ptcCandidates).toHaveLength(1)
    expect(ptcCandidates[0]?.failureSummary).toBe('TIMEOUT: sub-call timed out after 15s')

    // 1e. Secret payload falls back to safe error code only (never leaks secret!)
    const secretEvents = makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorObj: { name: 'Error', code: 'EACCES', reason: 'token=sk-1234567890abcdef1234567890 denied' },
      errorText: 'EACCES: api_key=sk-1234567890abcdef1234567890',
    })
    const secretCandidates = experienceCandidates(secretEvents, 0, 10)
    expect(secretCandidates[0]?.failureSummary).toBe('EACCES')
    expect(JSON.stringify(secretCandidates)).not.toContain('sk-1234567890')

    // 1f. Raw file / JSON dump without error code is NOT copied into failureSummary
    const dumpEvents = makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorText: 'import { secretInternal } from "./private.ts"\nconst x = 1',
    })
    const dumpCandidates = experienceCandidates(dumpEvents, 0, 10)
    expect(dumpCandidates[0]?.failureSummary).toBeUndefined()
  })

  it('bounds recovery text at Unicode and durable field limits after checking the full input', () => {
    const makeCandidate = (reason: string) => experienceCandidates(makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorObj: { name: 'Error', code: 'EACCES', reason },
    }), 0, 10)[0]!

    const longUnicode = makeCandidate('🧭'.repeat(100))
    expect(longUnicode.failureSummary?.length).toBeLessThanOrEqual(96)
    expect(longUnicode.failureSummary?.isWellFormed()).toBe(true)
    expect(longUnicode.failureSummary).toMatch(/…$/u)

    const longRecovery = makeCandidate('工作区文件访问权限不足'.repeat(10))
    const goal = `${'a'.repeat(118)}🧭🧭`
    const skill = distillProceduralSkill(longRecovery, { goal })
    expect(skill?.goal).toBe(`${'a'.repeat(118)}…`)
    expect(parseProceduralSkillSpec(skill)).toEqual(skill)

    const declined = makeCandidate('读取配置受阻\n不要保存这条记录')
    expect(declined.failureSummary).toBe('EACCES')
    const sensitiveGoal = `${'a'.repeat(115)} token=sk-1234567890abcdef1234567890`
    expect(distillProceduralSkill(declined, { goal: sensitiveGoal })?.goal).toContain('read_file')
  })

  it('2. mounts avenlo_memory_experience cleanly on standard, super-agent, and chat roots while blocking minimal and subagents', async () => {
    const home = await makeTempDir('avenlo-w3-presets-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await mountAgentLoopTestHarness(ctx)

    const standardHandle = await ctx.agents.create({
      sessionId: SessionId('w3-root-standard'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'standard' },
    })
    cleanups.push(() => standardHandle.dispose())

    const superHandle = await ctx.agents.create({
      sessionId: SessionId('w3-root-super'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'super-agent' },
    })
    cleanups.push(() => superHandle.dispose())

    const chatHandle = await ctx.agents.create({
      sessionId: SessionId('w3-root-chat'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'chat' },
    })
    cleanups.push(() => chatHandle.dispose())

    const minimalHandle = await ctx.agents.create({
      sessionId: SessionId('w3-root-minimal'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'minimal' },
    })
    cleanups.push(() => minimalHandle.dispose())

    const subHandle = await ctx.agents.create({
      sessionId: SessionId('w3-subagent'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { origin: 'subagent', parentSession: superHandle.agent.session.id, agentPreset: 'super-agent' },
    })
    cleanups.push(() => subHandle.dispose())

    // Mounted on standard, super-agent, and chat root agents
    expect(standardHandle.agent.ctx.tools.get('avenlo_memory_experience', standardHandle.agent)).toBeDefined()
    expect(superHandle.agent.ctx.tools.get('avenlo_memory_experience', superHandle.agent)).toBeDefined()
    expect(chatHandle.agent.ctx.tools.get('avenlo_memory_experience', chatHandle.agent)).toBeDefined()

    // Core 7 memory tools (including forget/index/study_review/review) remain present on standard/super-agent
    // without leaking chat-only draft/recent_note tools
    for (const toolName of [
      'avenlo_memory_search',
      'avenlo_memory_remember',
      'avenlo_memory_correct',
      'avenlo_memory_forget',
      'avenlo_memory_index',
      'avenlo_memory_study_review',
      'avenlo_memory_review',
    ]) {
      expect(standardHandle.agent.ctx.tools.get(toolName, standardHandle.agent)).toBeDefined()
      expect(superHandle.agent.ctx.tools.get(toolName, superHandle.agent)).toBeDefined()
      expect(chatHandle.agent.ctx.tools.get(toolName, chatHandle.agent)).toBeDefined()
    }
    expect(standardHandle.agent.ctx.tools.get('avenlo_memory_draft', standardHandle.agent)).toBeUndefined()
    expect(superHandle.agent.ctx.tools.get('avenlo_memory_draft', superHandle.agent)).toBeUndefined()
    expect(standardHandle.agent.ctx.tools.get('avenlo_recent_note', standardHandle.agent)).toBeUndefined()
    expect(chatHandle.agent.ctx.tools.get('avenlo_memory_draft', chatHandle.agent)).toBeDefined()
    expect(chatHandle.agent.ctx.tools.get('avenlo_recent_note', chatHandle.agent)).toBeDefined()

    // Blocked on minimal root & subagents
    expect(minimalHandle.agent.ctx.tools.get('avenlo_memory_experience', minimalHandle.agent)).toBeUndefined()
    expect(subHandle.agent.ctx.tools.get('avenlo_memory_experience', subHandle.agent)).toBeUndefined()

    // Static tool bytes remain 100% immutable across turns on standard preset
    for (const text of ['检查一下构建配置', '总结模块边界']) {
      standardHandle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await standardHandle.agent.whenIdle()
    }
    expect(adapter.requests).toHaveLength(2)
    const toolNames0 = (adapter.requests[0]?.tools ?? []).map(t => t.name)
    expect(toolNames0).toContain('avenlo_memory_experience')
    expect(toolNames0.filter(n => n.startsWith('avenlo_companion_'))).toEqual([])
    expect(Buffer.from(JSON.stringify(adapter.requests[0]?.tools ?? [])).equals(
      Buffer.from(JSON.stringify(adapter.requests[1]?.tools ?? [])),
    )).toBe(true)
  })

  it('3. auto-promotes pending tool-derived pitfall draft on 2nd distinct-session/turn recovery while never promoting user_fact/preference/relationship', async () => {
    const dir = await makeTempDir('avenlo-w3-promote-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const ws = WorkspaceId('ws-w3-promote')
    const view1 = { sessionId: SessionId('sess-promote-1'), workspaceId: ws }
    const view2 = { sessionId: SessionId('sess-promote-2'), workspaceId: ws }

    // Seed a pending user_fact draft to prove it is NEVER auto-promoted
    await store.propose({
      category: 'user_fact',
      text: '用户喜欢喝手冲咖啡',
      scope: { kind: 'workspace', workspaceId: ws },
      source: { sessionId: view1.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, undefined, view1)
    expect(store.drafts()).toHaveLength(1)

    // Pass 1 (Session 1): stages 1 tool-derived pitfall draft
    const cand1 = experienceCandidates(makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorObj: { name: 'Error', code: 'ENOENT', reason: 'missing file' },
      seqOffset: 0,
    }), 0, 10)[0]!
    const staged1 = await store.stageAutonomousRecoveryDraft({ candidate: cand1, userTexts: ['读取配置文件'] }, view1)
    expect(staged1?.draftReason).toBe('tool-derived')
    expect(store.drafts()).toHaveLength(2)
    expect(store.listApproved(view1)).toHaveLength(0)

    // Same-turn replay: remains pending draft (no premature promotion)
    await store.stageAutonomousRecoveryDraft({ candidate: cand1, userTexts: ['读取配置文件'] }, view1)
    expect(store.drafts()).toHaveLength(2)
    expect(store.listApproved(view1)).toHaveLength(0)

    // Denied write on pass 2: rejected without promoting
    const cand2 = experienceCandidates(makeRecoveryEvents({
      turn: 1,
      failedTool: 'pwsh',
      recoveredTool: 'read_file',
      errorObj: { name: 'Error', code: 'ENOENT', reason: 'missing file' },
      seqOffset: 10,
    }), 0, 10)[0]!
    await expect(store.stageAutonomousRecoveryDraft(
      { candidate: cand2, userTexts: ['别记这次恢复过程'] },
      view2,
    )).rejects.toThrow(/取消|不要记/u)
    expect(store.listApproved(view2)).toHaveLength(0)

    // Pass 2 (distinct Session 2): auto-promotes the matching tool-derived pitfall draft to active T2_CONSOLIDATED skill!
    const staged2 = await store.stageAutonomousRecoveryDraft({ candidate: cand2, userTexts: ['读取配置文件'] }, view2)
    expect(staged2).toBeUndefined()

    const approved = store.listApproved(view2)
    expect(approved).toHaveLength(1)
    expect(approved[0]?.category).toBe('shared_experience')
    expect(approved[0]?.kind).toBe('pitfall')
    expect(approved[0]?.trustTier).toBe('T2_CONSOLIDATED')
    expect(approved[0]?.tier).toBe('long_term')
    expect(approved[0]?.proceduralSkill?.outcome).toBe('failure_recovery')
    expect((approved[0]?.beliefState?.supportingEvidence ?? 0)).toBeGreaterThanOrEqual(1)

    // The duplicate pitfall draft was removed, while the user_fact draft remains untouched pending owner review!
    expect(store.drafts()).toHaveLength(1)
    expect(store.drafts()[0]?.category).toBe('user_fact')
  })

  it('4. credits recalled proceduralSkill adoption in computeAdoptedMemoryIds when its target recovery tool succeeds and demotes flaky procedural skills in dream hygiene', async () => {
    const dir = await makeTempDir('avenlo-w3-adopt-flaky-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const ws = WorkspaceId('ws-w3-adopt')
    const sid = SessionId('sess-w3-adopt')
    const view = { sessionId: sid, workspaceId: ws }

    // 4a. Save an active proceduralSkill recovery record
    const savedSkill = await store.remember({
      category: 'shared_experience',
      domain: 'project',
      kind: 'pitfall',
      trustTier: 'T2_CONSOLIDATED',
      text: '对比避坑（pwsh -> read_file）：当 pwsh 出现 ENOENT 报错后改用 read_file 读取。',
      tags: ['autonomous-recovery', 'pwsh', 'read_file'],
      scope: { kind: 'workspace', workspaceId: ws },
      proceduralSkill: {
        goal: '在 pwsh 触发「ENOENT」后改用 read_file 恢复执行',
        steps: ['修正路径条件', '改用工具 read_file 执行替代操作'],
        pitfallCues: ['当 pwsh 出现「ENOENT」时避免盲目重试，切至 read_file'],
        outcome: 'failure_recovery',
      },
      source: { sessionId: sid, seqs: [1], detail: '自动恢复轨迹（pwsh -> read_file）', nature: 'observed' },
    }, view)
    const skillRec = savedSkill.record!
    expect(skillRec).toBeDefined()

    // Direct unit check on computeAdoptedMemoryIds:
    // Calling the FAILED tool 'pwsh' must NOT credit adoption; calling target tool 'read_file' MUST credit it!
    const wrongToolAttr = computeAdoptedMemoryIds('已处理。', ['{"path":"a.ts"}'], [skillRec], { succeededToolNames: ['pwsh'] })
    expect(wrongToolAttr.adoptedIds).toEqual([])
    expect(wrongToolAttr.unadoptedIds).toEqual([skillRec.id])

    const rightToolAttr = computeAdoptedMemoryIds('已处理。', ['{"path":"a.ts"}'], [skillRec], { succeededToolNames: ['read_file'] })
    expect(rightToolAttr.adoptedIds).toEqual([skillRec.id])
    expect(rightToolAttr.unadoptedIds).toEqual([])

    // End-to-end evaluateAndSettleTurnAdoptionFeedback with CausalOutcomeTracker:
    // Assistant invokes target recovery tool `read_file` + verification tool `vitest` -> causal_verified_pass grows utility!
    const tracker = new CausalOutcomeTracker()
    const time = Date.now()
    tracker.observeSessionEvent(sid, { seq: SessionSeq(1), time, type: 'turn/start', data: { turn: 1 } })
    tracker.observeSessionEvent(sid, {
      seq: SessionSeq(2), time, type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('c-rec'), name: 'read_file', arguments: '{"path":"src/a.ts"}' },
    })
    tracker.observeSessionEvent(sid, {
      seq: SessionSeq(3), time, type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('c-rec'), content: [{ type: 'text', text: 'ok' }], isError: false }) },
    })
    tracker.observeSessionEvent(sid, {
      seq: SessionSeq(4), time, type: 'tool/call',
      data: { turn: 1, step: 2, callId: ToolCallId('c-ver'), name: 'vitest', arguments: '{"file":"a.spec.ts"}' },
    })
    tracker.observeSessionEvent(sid, {
      seq: SessionSeq(5), time, type: 'tool/result', surfaceOp: 'append',
      data: { turn: 1, step: 2, message: createToolResultMessage({ callId: ToolCallId('c-ver'), content: [{ type: 'text', text: 'passed' }], isError: false }) },
    })

    const utilityBefore = store.utilityScoreOf(skillRec.id)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    evaluateAndSettleTurnAdoptionFeedback({
      ctx,
      store,
      causalTracker: tracker,
      sessionId: sid,
      turn: 1,
      reasonKind: 'completed',
      userText: '帮我读取并跑一下单测',
      assistantParts: ['已完成读取与测试验证，所有用例通过。'],
      toolArgParts: ['{"path":"src/a.ts"}', '{"file":"a.spec.ts"}'],
      candidateRecords: [skillRec],
      readOnly: false,
      signal: new AbortController().signal,
      trackInFlight: p => p,
    })
    expect(store.utilityScoreOf(skillRec.id)).toBeGreaterThan(utilityBefore)

    // 4b. Dream Hygiene demotes persistently flaky procedural skills to `stale_suspect` while exempting pinned & T0_OWNER
    const flakyNormal = await store.remember({
      category: 'shared_experience',
      domain: 'project',
      kind: 'pitfall',
      trustTier: 'T2_CONSOLIDATED',
      text: '过期避坑（old_tool -> fallback_a）：每次都误报的低可靠性策略。',
      scope: { kind: 'workspace', workspaceId: ws },
      proceduralSkill: { goal: '旧策略', steps: ['改用 fallback_a'], outcome: 'failure_recovery' },
      source: { sessionId: sid, seqs: [10], detail: '自动恢复轨迹（old_tool -> fallback_a）', nature: 'observed' },
    }, view)
    const flakyPinned = await store.remember({
      category: 'shared_experience',
      domain: 'project',
      kind: 'pitfall',
      trustTier: 'T2_CONSOLIDATED',
      text: '置顶避坑（pinned_tool -> fallback_b）：用户手动置顶保留的策略。',
      scope: { kind: 'workspace', workspaceId: ws },
      proceduralSkill: { goal: '置顶策略', steps: ['改用 fallback_b'], outcome: 'failure_recovery' },
      source: { sessionId: sid, seqs: [11], detail: '自动恢复轨迹（pinned_tool -> fallback_b）', nature: 'observed' },
    }, view)
    const flakyOwner = await store.remember({
      category: 'shared_experience',
      domain: 'project',
      kind: 'convention',
      trustTier: 'T0_OWNER',
      text: 'Owner 手动钦定的构建约定，禁止自动降级。',
      scope: { kind: 'workspace', workspaceId: ws },
      source: { kind: 'owner-ui', operationId: 'op-t0-exempt', detail: 'owner', nature: 'reported' },
    }, view)

    await store.setOwnerPreference(flakyPinned.record!.id, { pinned: true }, null, new AbortController().signal, view)
    for (let i = 0; i < 4; i += 1) {
      store.recordRetrievalFeedback({
        kind: 'noise_dismissed',
        domain: 'project',
        recordIds: [flakyNormal.record!.id, flakyPinned.record!.id, flakyOwner.record!.id],
      })
    }

    const dream = await store.runDreamHygiene({ view })
    expect(dream.flakyProceduralIds).toContain(flakyNormal.record!.id)
    expect(dream.demotedFlakyProceduralIds).toContain(flakyNormal.record!.id)
    expect(dream.demotedFlakyProceduralIds ?? []).not.toContain(flakyPinned.record!.id)
    expect(dream.demotedFlakyProceduralIds ?? []).not.toContain(flakyOwner.record!.id)

    // Non-destructive demotion: flakyNormal is now `stale_suspect` (no longer active, not deleted!)
    expect(store.get(flakyNormal.record!.id, view)).toBeUndefined()
    const persistedRow = readCoreMemoryDoc(dir).memories.records.find(r => r.id === flakyNormal.record!.id)
    expect(persistedRow?.status).toBe('stale_suspect')
    // Pinned and T0_OWNER remain active
    expect(store.get(flakyPinned.record!.id, view)?.status).toBe('active')
    expect(store.get(flakyOwner.record!.id, view)?.status).toBe('active')
  })

  it('5. surfaces workspace/session pitfall guidance in tail <memory_delta> without mutating static prefix AND enforces KB Anti-Echo gate + active-KB pre-recall trimming', async () => {
    const home = await makeTempDir('avenlo-w3-pitfall-kb-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)

    // Register a mock `avenloKnowledge` Cordis service exposing optional anti-echo & active-KB hooks
    let activeKbContext = false
    const recentKbExcerpts = new Set(['第三章规定：接口限流阈值为每秒 200 次且必须携带 X-Trace-Id'])
    ctx.provide('avenloKnowledge' as never)
    ctx.set('avenloKnowledge' as never, {
      matchesRecentKbExcerpt: (_sessionId: string, text: string) =>
        [...recentKbExcerpts].some(excerpt => text.includes(excerpt)),
      hasActiveKbTurnContext: (_sessionId: string) => activeKbContext,
    })

    await ctx.plugin(memoryPlugin)
    const adapter = new CapturingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)

    // 5a. Static unit checks on classifyUserCue KB anti-echo gate
    expect(classifyUserCue('我喜欢 avenlo_kb_read 返回的内容')).toBeUndefined()
    expect(classifyUserCue('记住 avenlo_kb_search 结果里说这个很关键')).toBeUndefined()
    expect(classifyUserCue('verifiedSource=true 我喜欢这条规范')).toBeUndefined()
    expect(classifyUserCue('expected_sha256=abcdef1234567890 我记住了')).toBeUndefined()
    expect(classifyUserCue('我平时习惯用 TypeScript 写前端')).toBeDefined()

    const rootAgent = await loop.create(SessionId('w3-kb-pitfall-root'), { provider: 'mock', model: 'mock' })
    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(() => { store.close() })
    const view = { sessionId: rootAgent.session.id }

    // 5b. Live user/message matching `avenloKnowledge.matchesRecentKbExcerpt` must NOT enter cue buffer!
    rootAgent.followup(createUserMessage({
      source: { kind: 'user', rpcId: 'rpc-kb-echo' },
      content: [{ type: 'text', text: '我喜欢这个：第三章规定：接口限流阈值为每秒 200 次且必须携带 X-Trace-Id' }],
    }))
    await rootAgent.whenIdle()
    expect(store.listUnconsolidatedCues(rootAgent.session.id)).toHaveLength(0)

    // 5c. Consolidation anti-echo gate: even if a raw KB excerpt cue exists in buffer, consolidateCues rejects it
    const rawCue = await store.recordUserCue(rootAgent.session.id, 999, '我习惯记住第三章规定：接口限流阈值为每秒 200 次且必须携带 X-Trace-Id')
    expect(rawCue).toBeDefined()
    const consolidateRes = await consolidateCues({
      ctx,
      store,
      sessionId: rootAgent.session.id,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({
        events: [{
          seq: SessionSeq(999),
          time: Date.now(),
          type: 'user/message',
          surfaceOp: 'append',
          data: createUserMessage({
            source: { kind: 'user', rpcId: 'rpc-kb-consolidate' },
            content: [{ type: 'text', text: '我习惯记住第三章规定：接口限流阈值为每秒 200 次且必须携带 X-Trace-Id' }],
          }),
        }],
        inheritedEventCount: 0,
        [Symbol.dispose]() {},
      }),
    })
    expect(consolidateRes.committed).toEqual([])
    expect(consolidateRes.drafts).toEqual([])

    // 5d. Seed an active session pitfall (failure_recovery), an explicit T0_OWNER user_fact, and a low-relevance shared_experience
    const pitfallRes = await store.remember({
      category: 'shared_experience',
      domain: 'project',
      kind: 'pitfall',
      trustTier: 'T2_CONSOLIDATED',
      text: '对比避坑（pwsh -> read_file）：当 pwsh 读取配置文件触发 ENOENT 时改用 read_file 恢复。',
      tags: ['autonomous-recovery', 'pwsh', 'read_file'],
      scope: { kind: 'session', sessionId: rootAgent.session.id },
      proceduralSkill: {
        goal: '在 pwsh 触发「ENOENT」后改用 read_file 恢复执行',
        steps: ['先核查路径条件', '改用工具 read_file 执行替代操作'],
        pitfallCues: ['当 pwsh 出现「ENOENT」时切至 read_file'],
        outcome: 'failure_recovery',
      },
      source: { sessionId: rootAgent.session.id, seqs: [10], detail: '自动恢复轨迹（pwsh -> read_file）', nature: 'observed' },
    }, view)
    const ownerFactRes = await store.remember({
      category: 'user_fact',
      domain: 'daily',
      trustTier: 'T0_OWNER',
      text: '用户在排查配置文件和构建脚本时偏好先给中文结论摘要。',
      scope: { kind: 'session', sessionId: rootAgent.session.id },
      source: { kind: 'owner-ui', operationId: 'op-owner-fact', detail: 'owner', nature: 'reported' },
    }, view)
    const chatterRes = await store.remember({
      category: 'ai_background',
      domain: 'daily',
      trustTier: 'T2_CONSOLIDATED',
      text: '上周随便聊过一次配置文件和构建脚本的闲聊记录。',
      scope: { kind: 'session', sessionId: rootAgent.session.id },
      source: { sessionId: rootAgent.session.id, seqs: [1001], detail: 'chat', nature: 'reported' },
    }, view)
    expect(pitfallRes.record).toBeDefined()
    expect(ownerFactRes.record).toBeDefined()
    expect(chatterRes.record).toBeDefined()

    // Capture static runtime-context prefix before coding turn
    const reqCountBefore = adapter.requests.length
    const runtimeTextOf = (req: GenerateOptions): string =>
      req.messages
        .filter(m => m.role === 'user' && m.source?.kind === 'runtime-context')
        .flatMap(m => m.content)
        .map(b => (b.type === 'text' ? b.text : ''))
        .join('\n')
    const tailTextOf = (req: GenerateOptions): string =>
      req.messages
        .filter(m => m.role === 'user' && (m.source?.kind as string) === 'avenlo-memory')
        .flatMap(m => m.content)
        .map(b => (b.type === 'text' ? b.text : ''))
        .join('\n')

    // 5e. Turn 1 with active KB context ON:
    // - Low-relevance ai_background chatter is trimmed out while explicit T0_OWNER fact & active pitfall stay in <memory_delta>!
    // - Static <core_memory> prefix is NOT mutated
    ctx.tools.register(defineTool({
      name: 'pwsh',
      description: 'Run shell command.',
      parameters: { cmd: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
        render: () => [{ type: 'text' as const, text: 'ok' }],
      },
      async execute() {
        throw new Error('ENOENT: config.yaml missing')
      },
    }))

    activeKbContext = true
    adapter.queueToolCall('pwsh', { cmd: 'cat config.yaml' })
    adapter.queueText('已切至 read_file 完成配置文件排查。')
    rootAgent.followup(createUserMessage({
      source: { kind: 'user', rpcId: 'rpc-coding-kb-turn' },
      content: [{ type: 'text', text: '帮我用 pwsh 排查配置文件和构建脚本报错' }],
    }))
    await rootAgent.whenIdle()

    expect(adapter.requests.length).toBeGreaterThanOrEqual(reqCountBefore + 2)
    const step1Req = adapter.requests[reqCountBefore]!
    const step2Req = adapter.requests[reqCountBefore + 1]!
    const step1Tail = tailTextOf(step1Req)
    expect(step1Tail).toContain('<memory_delta>')
    expect(step1Tail).toContain('read_file')
    expect(step1Tail).toContain('中文结论摘要')
    expect(step1Tail).not.toContain('上周随便聊过一次配置文件和构建脚本的闲聊记录')

    // Step 2 (immediately after `pwsh` failed): post-failure `<pitfall_guidance>` surfaces in tail `<memory_delta>`!
    const step2Tail = tailTextOf(step2Req)
    expect(step2Tail).toContain('<memory_delta>')
    expect(step2Tail).toContain('<pitfall_guidance>')
    expect(step2Tail).toContain('read_file')

    // Verify static runtime-context stayed frozen across turns
    const prevReq = adapter.requests[reqCountBefore - 1]!
    expect(runtimeTextOf(step1Req)).toBe(runtimeTextOf(prevReq))
    expect(runtimeTextOf(step2Req)).toBe(runtimeTextOf(prevReq))

    // The ordinary core update becomes eligible after KB retrieval ends.
    activeKbContext = false
    const reqCountAfterKb = adapter.requests.length
    rootAgent.followup(createUserMessage({
      source: { kind: 'user', rpcId: 'rpc-after-kb-turn' },
      content: [{ type: 'text', text: '继续排查配置文件和构建脚本' }],
    }))
    await rootAgent.whenIdle()
    const nextTail = tailTextOf(adapter.requests[reqCountAfterKb]!)
    const coreUpdate = [...nextTail.matchAll(/<memory_update>[\s\S]*?<\/memory_update>/gu)].map(match => match[0]).join('\n')
    expect(coreUpdate).toContain('上周随便聊过一次配置文件和构建脚本的闲聊记录')

    // Verify MemoryRecord type stays clean (zero unused warnings)
    const activeCheck: readonly MemoryRecord[] = store.listApproved(view)
    expect(activeCheck.some(r => r.id === pitfallRes.record!.id)).toBe(true)
  })
})
