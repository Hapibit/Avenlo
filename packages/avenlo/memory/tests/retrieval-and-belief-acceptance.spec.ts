import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { buildAutonomousRecoveryProposal, experienceCandidates } from '../src/experience.ts'
import { evaluateTurnCausalOutcome } from '../src/retrieval-harness.ts'
import { closeAllRuntimeDbs, closeRuntimeDb, getRuntimeDbPoolStats, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  closeAllRuntimeDbs()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeRuntimeDb(dir)
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

class IdleAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractTagContent(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'u').exec(text)
  return match?.[0] ?? ''
}

function registerWorkspace(
  ctx: Context,
  entries: readonly { readonly id: WorkspaceId; readonly path: string; readonly sessionIds: readonly SessionId[] }[],
): void {
  ctx.provide('workspaceRegistry', {
    list: () => entries,
    get: (id: WorkspaceId) => entries.find(entry => entry.id === id),
  } as never)
}

describe('Memory Retrieval, Slot Firewall & Belief Persistence Acceptance Suite', () => {
  it('enforces P1 manifest lock: blocks global C++ memory from <core_memory> and <recalled_memory> in Cargo.toml-only workspace without P2/P0 hints', async () => {
    const wsRoot = await makeTempDir('avenlo-r2-acc-p1-ws-')
    await writeFile(join(wsRoot, 'Cargo.toml'), '[package]\nname = "cargo-only-service"\nversion = "0.1.0"\n', 'utf8')

    const home = await makeTempDir('avenlo-r2-acc-p1-home-')
    vi.stubEnv('DSH_HOME', home)

    const wsId = WorkspaceId('ws-cargo-only')
    const rootSessionId = SessionId('sess-cargo-only')
    const view: MemoryView = { sessionId: rootSessionId, workspaceId: wsId }

    const memoryDir = join(home, 'avenlo', 'memory')
    const seedStore = await MemoryStore.open(memoryDir)
    try {
      seedStore.registerWorkspaceRoot(wsId, wsRoot)
      await seedStore.remember({
        category: 'user_fact',
        text: '使用 CMake 构建 C++20 模块和静态库',
        source: { sessionId: rootSessionId, seqs: [1], detail: 'global cpp rule', nature: 'reported' },
        scope: { kind: 'global' },
        domain: 'project',
        kind: 'convention',
      }, view, undefined, { confirmed: true })

      await seedStore.remember({
        category: 'user_fact',
        text: '协作时先给结论再列步骤，避免冗长铺垫',
        source: { sessionId: rootSessionId, seqs: [2], detail: 'global feedback', nature: 'reported' },
        scope: { kind: 'global' },
        domain: 'project',
        kind: 'feedback',
      }, view, undefined, { confirmed: true })
    } finally {
      seedStore.close()
    }

    // 1. Direct MemoryStore check: query has zero Rust/Cargo P0 keywords and workspace has NO Rust memories (pure P1 manifest lock)
    const directStore = await MemoryStore.open(memoryDir)
    cleanups.push(async () => { directStore.close() })
    directStore.registerWorkspaceRoot(wsId, wsRoot)

    const neutralQuery = '构建项目模块和静态库需要注意什么检查规则'
    const coreText = directStore.renderCoreContext(rootSessionId, new Set<number>(), view)
    expect(coreText).not.toContain('CMake')
    expect(coreText).toContain('先给结论再列步骤')

    const recalledSync = directStore.renderRelevantContext(rootSessionId, new Set<number>(), neutralQuery, view)
    expect(recalledSync).not.toContain('CMake')

    const recalledAsync = await directStore.renderRecalledContextAsyncDetailed(
      rootSessionId,
      new Set<number>(),
      neutralQuery,
      view,
    )
    expect(recalledAsync.text).not.toContain('CMake')

    // Explicit search remains exempt from passive firewall suppression
    const explicit = directStore.search('CMake', undefined, 5, view)
    expect(explicit.some(item => item.text.includes('CMake'))).toBe(true)

    // 2. End-to-end plugin systemPrompt assembly check with neutral user prompt (no Rust/Cargo mention)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    registerWorkspace(ctx, [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }])
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    const assembly = await ctx.systemPrompt.assemble({
      agent: root,
      pendingUserTexts: [neutralQuery],
    })
    const recentBlock = assembly.contexts.find(c => c.name === 'avenlo-memory:recent')?.text ?? ''
    expect(extractTagContent(recentBlock, 'core_memory')).not.toContain('CMake')
    expect(extractTagContent(recentBlock, 'core_memory')).toContain('先给结论再列步骤')
    expect(extractTagContent(recentBlock, 'recalled_memory')).not.toContain('CMake')
  })

  it('persists belief refinements across SQLite reopen, prunes cleanly on reconcileFromDisk/clear, and wires contrastive recovery beliefs', async () => {
    const dir = await makeTempDir('avenlo-r2-acc-belief-')
    const wsId = WorkspaceId('ws-belief-acc')
    const sessionId = SessionId('sess-belief-acc')
    const view: MemoryView = { sessionId, workspaceId: wsId }

    const store1 = await MemoryStore.open(dir)
    const recA = (await store1.remember({
      category: 'user_fact',
      text: '排查网关超时先检查连接池配置与健康探针',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [1], detail: 'gateway tip A', nature: 'reported' },
    }, view)).record!
    const recB = (await store1.remember({
      category: 'user_fact',
      text: '排查网关超时先核对负载均衡与连接池阈值',
      domain: 'project',
      kind: 'pitfall',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [2], detail: 'gateway tip B', nature: 'reported' },
    }, view)).record!

    for (let i = 0; i < 3; i += 1) {
      store1.recordRetrievalFeedback({ kind: 'causal_verified_pass', domain: 'project', recordIds: [recA.id] })
      store1.recordRetrievalFeedback({ kind: 'causal_regression', domain: 'project', recordIds: [recB.id] })
    }
    store1.close()

    // Reopen fresh MemoryStore and MemoryUsageTracker hydrated from SQLite runtime DB
    const store2 = await MemoryStore.open(dir)
    cleanups.push(async () => { store2.close() })

    const ranked = (await store2.recallDetailed('排查网关超时连接池', view, undefined, 5)).records
    const idxA = ranked.findIndex(item => item.id === recA.id)
    const idxB = ranked.findIndex(item => item.id === recB.id)
    expect(idxA).toBeGreaterThanOrEqual(0)
    expect(idxB).toBeGreaterThanOrEqual(0)
    expect(idxA).toBeLessThan(idxB)

    const dbCheck = new MemoryRuntimeDb(dir)
    const tracker = new MemoryUsageTracker()
    tracker.hydrateFromRuntimeDb(dbCheck)
    const beliefA = tracker.effectiveBeliefOf(recA)
    const beliefB = tracker.effectiveBeliefOf(recB)
    expect(beliefA).toBeDefined()
    expect(beliefA!.supportingEvidence).toBeGreaterThanOrEqual(3)
    expect(beliefA!.confidence).toBeGreaterThan(0.7)
    expect(beliefB).toBeDefined()
    expect(beliefB!.refutingEvidence).toBeGreaterThanOrEqual(3)
    expect(beliefB!.confidence).toBeLessThan(0.5)

    // Delete recB on disk and reconcile -> recB belief pruned while recA belief retained
    await store2.forget([recB.id], new AbortController().signal, [recB], view)
    const docWithoutB: MemoryDocument = {
      format: 2,
      drafts: [],
      records: [recA],
      approvals: [],
      evolutions: [],
      cautious: false,
    }
    tracker.reconcileFromDisk(dbCheck, docWithoutB)
    expect(tracker.effectiveBeliefOf({ id: recB.id })).toBeUndefined()
    expect(tracker.effectiveBeliefOf(recA)?.supportingEvidence).toBeGreaterThanOrEqual(3)

    // clear() resets in-memory overlay without destroying SQLite persistence
    tracker.clear()
    expect(tracker.effectiveBeliefOf({ id: recA.id })).toBeUndefined()

    const trackerReloaded = new MemoryUsageTracker()
    trackerReloaded.hydrateFromRuntimeDb(dbCheck)
    expect(trackerReloaded.effectiveBeliefOf(recA)?.supportingEvidence).toBeGreaterThanOrEqual(3)

    // Experience API: failed bash -> successful read distills contrastive recovery strategy & initial beliefState
    const events: SessionEvent[] = [
      { seq: SessionSeq(0), time: 1, type: 'turn/start', data: { turn: 1 } },
      {
        seq: SessionSeq(1),
        time: 2,
        type: 'user/message',
        surfaceOp: 'append',
        data: createUserMessage({ source: { kind: 'user', rpcId: 'u-exp' }, content: [{ type: 'text', text: '检查文件' }] }),
      },
      {
        seq: SessionSeq(2),
        time: 3,
        type: 'tool/call',
        data: { turn: 1, step: 1, callId: ToolCallId('c-fail'), name: 'bash', arguments: '{"command":"cat missing.ts"}' },
      },
      {
        seq: SessionSeq(3),
        time: 4,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId('c-fail'), isError: true, content: [{ type: 'text', text: 'ENOENT' }] }) },
      },
      {
        seq: SessionSeq(4),
        time: 5,
        type: 'tool/call',
        data: { turn: 1, step: 2, callId: ToolCallId('c-ok'), name: 'read_file', arguments: '{"path":"src/index.ts"}' },
      },
      {
        seq: SessionSeq(5),
        time: 6,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, step: 2, message: createToolResultMessage({ callId: ToolCallId('c-ok'), isError: false, content: [{ type: 'text', text: 'ok' }] }) },
      },
      { seq: SessionSeq(6), time: 7, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const candidates = experienceCandidates(events, 0)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.recoveredFromTools).toEqual(['bash'])
    const recovery = buildAutonomousRecoveryProposal({
      candidate: candidates[0]!,
      view,
      existingDrafts: [],
      existingActiveRecords: [],
    })
    expect(recovery?.proposal.proceduralSkill?.outcome).toBe('failure_recovery')
    expect(recovery?.proposal.beliefState).toMatchObject({ confidence: 0.6, supportingEvidence: 1 })
  })

  it('never emits hit_helpful on turns with tool or verification errors even on fallback_surface', async () => {
    // 1. Direct RetrievalHarness check on single verification error & single non-verification error
    const verifyErrDecision = evaluateTurnCausalOutcome({
      sessionId: 'acc-s1',
      turn: 1,
      reasonKind: 'completed',
      injectedIds: ['mem-1' as never],
      pinnedIds: new Set(),
      adoptedIds: ['mem-1' as never],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'v1', name: 'bash', arguments: '{"command":"pnpm test"}', isVerification: true, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(verifyErrDecision.kind).toBe('fallback_surface')
    if (verifyErrDecision.kind === 'fallback_surface') {
      expect(verifyErrDecision.helpfulIds).toEqual([])
    }

    const toolErrDecision = evaluateTurnCausalOutcome({
      sessionId: 'acc-s1',
      turn: 2,
      reasonKind: 'completed',
      injectedIds: ['mem-2' as never],
      pinnedIds: new Set(),
      adoptedIds: ['mem-2' as never],
      unadoptedIds: [],
      toolCalls: [
        { callId: 'e1', name: 'edit_file', arguments: '{}', isVerification: false, settled: true, isError: true },
      ],
      failedVerificationStreakBefore: 0,
    })
    expect(toolErrDecision.kind).toBe('fallback_surface')
    if (toolErrDecision.kind === 'fallback_surface') {
      expect(toolErrDecision.helpfulIds).toEqual([])
    }

    // 2. End-to-end plugin harness: non-substantive turn with memory search + failing verification MUST NOT award hit_helpful
    const wsRoot = await makeTempDir('avenlo-r2-acc-err-ws-')
    const home = await makeTempDir('avenlo-r2-acc-err-home-')
    vi.stubEnv('DSH_HOME', home)
    const wsId = WorkspaceId('ws-err-no-helpful')
    const rootSessionId = SessionId('sess-err-no-helpful')

    const memoryDir = join(home, 'avenlo', 'memory')
    const seedStore = await MemoryStore.open(memoryDir)
    let seededId!: ReturnType<typeof seedStore.listApproved>[number]['id']
    try {
      seedStore.registerWorkspaceRoot(wsId, wsRoot)
      const res = await seedStore.remember({
        category: 'user_fact',
        text: '运行 vitest 前必须确保端口未被占用',
        domain: 'project',
        kind: 'convention',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: rootSessionId, seqs: [1], detail: 'port check rule', nature: 'reported' },
      }, { sessionId: rootSessionId, workspaceId: wsId })
      seededId = res.record!.id
    } finally {
      seedStore.close()
    }

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    registerWorkspace(ctx, [{ id: wsId, path: wsRoot, sessionIds: [rootSessionId] }])
    await ctx.plugin(memory)
    ctx.llm.registerAdapter(['mock'], new IdleAdapter())
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // Turn with memory injection + failing verification call + short reply (non-substantive)
    root.session.append('turn/start', { turn: 1 })
    root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '跑一下测试' }],
      source: { kind: 'user', rpcId: 'u-err-1' },
    }), { surfaceOp: 'append' })

    const searchRes = await ctx.tools.execute({
      name: 'avenlo_memory_search',
      callId: ToolCallId('search-err-turn'),
      arguments: { query: 'vitest' },
      agent: root,
      signal: new AbortController().signal,
    })
    expect(searchRes.isError).toBe(false)

    const verifyCallId = ToolCallId('verify-err-turn')
    root.session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: verifyCallId,
      name: 'bash',
      arguments: '{"command":"pnpm exec vitest run"}',
    })
    root.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: verifyCallId,
        isError: true,
        content: [{ type: 'text', text: '1 test failed' }],
      }),
    }, { surfaceOp: 'append' })
    root.session.append('assistant/message', {
      turn: 1,
      step: 2,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '失败了' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    root.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    await new Promise(resolveTick => setTimeout(resolveTick, 60))

    const inspectStore = await MemoryStore.open(memoryDir)
    cleanups.push(async () => { inspectStore.close() })
    const harnessState = inspectStore.getRetrievalHarnessState()
    expect(harnessState.stats.helpful).toBe(0)
    expect(inspectStore.utilityScoreOf(seededId)).toBeLessThanOrEqual(0)
  })

  it('maintains fast recall across 1,000+ records without SQLite handle self-eviction on own-process writes', async () => {
    const dir = await makeTempDir('avenlo-r2-acc-perf-')
    const wsRoot = await makeTempDir('avenlo-r2-acc-perf-ws-')
    await mkdir(join(wsRoot, 'src'), { recursive: true })
    await writeFile(join(wsRoot, 'src', 'app.ts'), 'export const appReady = true\n', 'utf8')

    const wsId = WorkspaceId('ws-perf-1k')
    const sessionId = SessionId('sess-perf-1k')
    const view: MemoryView = { sessionId, workspaceId: wsId }

    // Seed 1,020 records via durable memories.json + MemoryStore.open, then exercise live own-process writes
    const seedRecords: MemoryRecord[] = []
    for (let i = 0; i < 1020; i += 1) {
      const id = memoryId(`perf-rec-${String(i).padStart(4, '0')}`)
      seedRecords.push({
        id,
        factId: id,
        category: 'user_fact',
        text: i % 100 === 0
          ? `模块 ${i} 在 src/app.ts 使用严格超时阈值与断路器策略`
          : `常规工程记录条目 ${i}：模块 alpha-${i % 17} 需要遵循统一日志格式与错误边界`,
        domain: 'project',
        kind: i % 100 === 0 ? 'convention' : 'experience',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId, seqs: [i + 1], detail: `seed ${i}`, nature: 'reported' },
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        useCount: 0,
        status: 'active',
        approvedBy: 'direct',
        serialNo: i + 1,
      })
    }
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'memories.json'), `${JSON.stringify({
      format: 2,
      drafts: [],
      records: seedRecords,
      approvals: [],
      evolutions: [],
      cautious: false,
    } satisfies MemoryDocument, null, 2)}\n`, 'utf8')

    const store = await MemoryStore.open(dir)
    store.registerWorkspaceRoot(wsId, wsRoot)
    await store.remember({
      category: 'user_fact',
      text: '模块 live 在 src/app.ts 使用严格超时阈值与断路器策略',
      domain: 'project',
      kind: 'convention',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [2001], detail: 'live write', nature: 'reported' },
    }, view)

    // Warm up caches
    const warmup = await store.renderRecalledContextAsyncDetailed(
      sessionId,
      new Set<number>(),
      'src/app.ts 超时阈值与断路器策略',
      view,
    )
    expect(warmup.text).toContain('断路器策略')

    // Measure 20 recall calls on 1,020 records
    const latenciesMs: number[] = []
    for (let q = 0; q < 20; q += 1) {
      const start = performance.now()
      const res = store.renderRelevantContext(
        sessionId,
        new Set<number>(),
        `src/app.ts 断路器策略 模块 ${(q * 100) % 1000}`,
        view,
      )
      latenciesMs.push(performance.now() - start)
      expect(res.length).toBeGreaterThan(0)
    }
    latenciesMs.sort((a, b) => a - b)
    const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)]!
    // Contention-safe bound for multi-worker Vitest runs; strict solo <10ms target is gated by eval-memory-sota.ts.
    expect(p95).toBeLessThan(80)

    // Verify own-process writes do NOT cause SQLite handle identity self-eviction
    const statsBefore = getRuntimeDbPoolStats()
    const target = store.listApproved(view)[0]!
    for (let w = 0; w < 6; w += 1) {
      store.recordRetrievalFeedback({
        kind: 'hit_helpful',
        domain: 'project',
        recordIds: [target.id],
      })
      await store.recordMatchedUsage([target.id], view)
      await store.flushDirtyUsageStats()
      const metaCheck = store.getRetrievalHarnessState()
      expect(metaCheck.stats.helpful).toBeGreaterThan(0)
    }
    const statsAfter = getRuntimeDbPoolStats()
    expect(statsAfter.identityEvictions - statsBefore.identityEvictions).toBe(0)

    store.close()
    await rm(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  }, 60_000)
})
