import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as teaching from '@deepseek-ai/dsh-system-prompt/teaching-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memory from '../src/index.ts'
import { MemoryHost } from '../src/approval.ts'
import {
  BudgetLedger,
  budgetDynamicPreStepBlocks,
  closeStoreBudgetLedger,
  configureBackgroundBudgetLedger,
  configureTurnDynamicTokenBudget,
  DEFAULT_BACKGROUND_BUDGET_WINDOW,
  estimateMemoryTokenCount,
  getOrCreateStoreBudgetLedger,
} from '../src/budget-ledger.ts'
import { decodeStrictBatchDecisions, validateToolQuotedEvidence } from '../src/decision-decoder.ts'
import { enrichMemoryCardsWithModel } from '../src/llm-index.ts'
import { consolidateCues, MemoryUiRemote, parseConsolidatedCandidates } from '../src/remote.ts'
import { tryBackgroundText } from '../src/remote-background-text.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryView } from '../src/types.ts'
import {
  buildTargetScopedWriteGate,
  captureStoreWriteGateSnapshot,
  checkWriteGateSync,
  commitWithWriteGate,
  verifyStoreWriteGateBeforeAsyncCommit,
  WriteGateStaleError,
} from '../src/write-gate.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  configureBackgroundBudgetLedger(undefined)
  configureTurnDynamicTokenBudget(undefined)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function makeTempDir(prefix = 'avenlo-graft-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo', 'memory'))
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo', 'memory'))
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  return dir
}

class GraftTestAdapter extends LlmAdapter {
  pendingTool: { readonly name: string; readonly args: () => object } | undefined
  readonly requests: GenerateOptions[] = []
  private serial = 0

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128_000 },
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const call = this.pendingTool
    this.pendingTool = undefined
    if (call !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: ToolCallId(`graft-tc-${String(++this.serial)}`),
          name: call.name,
          arguments: JSON.stringify(call.args()),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractCoreBlock(req: GenerateOptions): string | undefined {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i]
    if (msg === undefined) continue
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.includes('<core_memory>')) {
        const match = /<core_memory>[\s\S]*?<\/core_memory>/u.exec(block.text)
        if (match !== null) return match[0]
      }
    }
  }
  return undefined
}

async function mountConsolidationAgent(dir: string, sessionKey = 'graft-root', withMemoryPlugin = false) {
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  if (withMemoryPlugin) {
    await ctx.plugin(teaching)
    await ctx.plugin(TokenMeter)
  }
  await ctx.plugin(UserQuestions)
  if (withMemoryPlugin) {
    const q = ctx.get('userQuestions')
    if (q !== undefined) {
      vi.spyOn(q, 'ask').mockImplementation(async req => ({
        answers: req.questions.map(item => ({ id: item.id, selected: [item.options?.[0]?.label ?? '保存记忆'] })),
      }))
    }
    await ctx.plugin(memory)
  }
  const adapter = new GraftTestAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId(sessionKey), { provider: 'mock', model: 'mock' })
  return { ctx, agent, adapter }
}

describe('Avenlo Memory 5 surgical grafts invariants', () => {
  it('Graft 1: enforces verbatim quote, strict in-batch IDs, enum intent, and duplicate slot rejection', () => {
    const decoded = decodeStrictBatchDecisions(JSON.stringify([
      {
        category: 'user_fact',
        text: '用户在项目里统一使用 pnpm 管理依赖',
        seqs: [1],
        quote: '统一用 pnpm 来装依赖',
        sourceIds: ['sess#1'],
        targetIds: ['mem-old-1'],
        subject: 'repo',
        attribute: 'pkgManager',
        condition: 'default',
        evolutionIntent: 'change',
      },
      {
        category: 'user_fact',
        text: '捏造引用测试',
        seqs: [1],
        quote: '完全没说过的原话摘录',
      },
      {
        category: 'user_fact',
        text: '越批来源测试',
        seqs: [1],
        sourceIds: ['other-session#999'],
      },
      {
        category: 'user_fact',
        text: '越批目标测试',
        seqs: [1],
        targetIds: ['hallucinated-mem-999'],
      },
      {
        category: 'user_fact',
        text: '非法意图枚举测试',
        seqs: [1],
        evolutionIntent: 'wipe_all',
      },
    ]), {
      sources: [{ id: 'sess#1', seq: 1, text: '咱们这个项目以后统一用 pnpm 来装依赖吧' }],
      allowedSourceIds: new Set(['sess#1', '1']),
      allowedTargetIds: new Set(['mem-old-1']),
      allowedSeqs: new Set([1]),
    })

    expect(decoded.ok).toBe(true)
    expect(decoded.accepted).toHaveLength(1)
    expect(decoded.accepted[0]?.quote).toBe('统一用 pnpm 来装依赖')
    expect(decoded.rejected.map(r => r.reason)).toEqual([
      'non-verbatim-quote',
      'out-of-batch-source-id',
      'out-of-batch-target-id',
      'invalid-evolution-intent',
    ])

    const duplicateSlot = decodeStrictBatchDecisions(JSON.stringify([
      {
        category: 'user_fact',
        text: '用户常驻北京',
        seqs: [1],
        subject: ' User ',
        attribute: 'City',
        condition: 'Current',
      },
      {
        category: 'user_fact',
        text: '用户常驻上海',
        seqs: [2],
        subject: 'user',
        attribute: 'city',
        condition: 'current',
      },
    ]), {
      sources: [
        { id: '1', seq: 1, text: '我现在住在北京' },
        { id: '2', seq: 2, text: '其实我现在住在上海' },
      ],
      allowedSeqs: new Set([1, 2]),
    })
    expect(duplicateSlot.accepted).toEqual([])
    expect(duplicateSlot.rejected).toHaveLength(2)
    expect(duplicateSlot.rejected.every(r => r.reason === 'duplicate-slot-conflict')).toBe(true)

    expect(validateToolQuotedEvidence({
      quote: '喜欢深度烘焙',
      evidence: '我平时喝美式咖啡最喜欢深度烘焙的豆子',
      verifiedTexts: ['我平时喝美式咖啡最喜欢深度烘焙的豆子'],
    }).ok).toBe(true)
    expect(validateToolQuotedEvidence({
      quote: '喜欢加糖拿铁',
      verifiedTexts: ['我平时喝美式咖啡最喜欢深度烘焙的豆子'],
    }).ok).toBe(false)
    expect(validateToolQuotedEvidence({
      quote: '假原话',
      evidence: '伪造的假原话证据串',
      verifiedTexts: ['我平时喝美式咖啡最喜欢深度烘焙的豆子'],
    }).ok).toBe(false)
  })

  it('Graft 1 & 5: grounded T2_CONSOLIDATED auto-commits while fabricated/untrusted filter or stage draft', async () => {
    const dir = await makeTempDir()
    const { ctx, agent } = await mountConsolidationAgent(dir, 'graft-1-5-root')
    const store = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })

    const rootSessionId = agent.session.id
    const wsId = WorkspaceId('ws-graft-1-5')
    const view: MemoryView = { sessionId: rootSessionId, workspaceId: wsId }

    const appendUser = (text: string): number =>
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' }).seq

    const s1 = appendUser('我平时编码最喜欢用双空格缩进和浅色主题')
    const s2 = appendUser('我平时注意饮食，我有糖尿病')
    await store.recordUserCue(rootSessionId, s1, '我平时编码最喜欢用双空格缩进和浅色主题')
    await store.recordUserCue(rootSessionId, s2, '我平时注意饮食，我有糖尿病')
    await store.idle()

    const events = agent.session.snapshotEvents()

    vi.spyOn(agent, 'tryGenerateEphemeral').mockResolvedValue({
      kind: 'text',
      text: JSON.stringify([
        {
          category: 'user_fact',
          text: '写代码偏好双空格缩进搭配浅色界面',
          seqs: [s1],
          quote: '用双空格缩进和浅色主题',
          sourceIds: [`${rootSessionId}#${String(s1)}`],
          scope: 'global',
        },
        {
          category: 'user_fact',
          text: '写代码绝对禁止分号',
          seqs: [s1],
          quote: '根本没说过禁止分号',
          scope: 'global',
        },
        {
          category: 'user_fact',
          text: '越批目标应被丢弃',
          seqs: [s1],
          replaces: 'ghost-not-in-batch',
          scope: 'global',
        },
        {
          category: 'user_fact',
          text: '我有糖尿病',
          seqs: [s2],
          quote: '我有糖尿病',
          scope: 'global',
        },
      ]),
    })

    const sig = new AbortController().signal
    const res = await consolidateCues({
      ctx,
      store,
      sessionId: rootSessionId,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events, [Symbol.dispose]() {} }),
    })

    expect(res.committed.map(c => c.text)).toEqual(['写代码偏好双空格缩进搭配浅色界面'])
    const active = store.listApproved(view)
    const committedRow = active.find(r => r.text === '写代码偏好双空格缩进搭配浅色界面')
    expect(committedRow?.trustTier).toBe('T2_CONSOLIDATED')
    expect(active.some(r => r.text.includes('禁止分号') || r.text.includes('越批目标'))).toBe(false)
    expect(res.drafts.map(d => d.text)).toEqual(['我有糖尿病'])
    expect(res.drafts[0]?.reason).toBe('sensitive')
    expect(active.some(r => r.text.includes('糖尿病'))).toBe(false)
    expect(parseConsolidatedCandidates('[]')).toEqual({ ok: true, candidates: [] })
  })

  it('Graft 2: change logs supersession; correct invalidates + purges episodic; erase purges + tombstones', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const wsId = WorkspaceId('ws-graft2')
    const view: MemoryView = { sessionId: SessionId('graft2-s1'), workspaceId: wsId }

    const teaOld = (await store.remember({
      category: 'user_fact',
      text: '平时下午常喝美式黑咖啡',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'user', nature: 'reported' },
    }, view)).record
    expect(teaOld).toBeDefined()
    if (teaOld === undefined) return

    const teaNew = (await store.remember({
      category: 'user_fact',
      text: '最近改喝无糖乌龙茶不再喝咖啡',
      replaces: teaOld.id,
      evolutionIntent: 'change',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'user', nature: 'reported' },
    }, view)).record
    expect(teaNew).toBeDefined()
    if (teaNew === undefined) return

    const histAfterChange = store.history(view)
    const oldCoffee = histAfterChange.find(r => r.id === teaOld.id)
    expect(oldCoffee?.status).toBe('superseded')
    expect(oldCoffee?.supersededBy).toBe(teaNew.id)
    expect(oldCoffee?.supersededAt).toBeDefined()
    expect(oldCoffee?.validTo).toBeDefined()
    expect(store.v3.queryEpisodes({ kind: 'supersession', workspaceId: String(wsId) })).toHaveLength(1)

    const falseFact = (await store.remember({
      category: 'user_fact',
      text: '错误记录：用户对花生严重过敏',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [3], detail: 'misheard', nature: 'reported' },
    }, view)).record
    expect(falseFact).toBeDefined()
    if (falseFact === undefined) return
    expect(store.v3.queryEpisodes({ query: '花生严重过敏', workspaceId: String(wsId) })).toHaveLength(1)

    const corrected = (await store.correct({
      category: 'user_fact',
      text: '纠偏事实：用户对花生并不过敏且经常吃花生酱',
      replaces: falseFact.id,
      evolutionIntent: 'correct',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: view.sessionId, seqs: [4], detail: 'correction', nature: 'reported' },
    }, view)).record
    expect(corrected).toBeDefined()
    if (corrected === undefined) return
    expect(corrected.status).toBe('active')

    const oldFalseAfterCorrect = store.history(view).find(r => r.id === falseFact.id)
    expect(oldFalseAfterCorrect?.status).toBe('invalidated')
    expect(oldFalseAfterCorrect?.invalidatedBy).toBe(corrected.id)
    expect(oldFalseAfterCorrect?.supersededBy).toBeUndefined()
    expect(oldFalseAfterCorrect?.supersededAt).toBeUndefined()
    expect(oldFalseAfterCorrect?.validTo).toBeDefined()
    expect(store.v3.queryEpisodes({ query: '花生严重过敏', workspaceId: String(wsId) })).toHaveLength(0)
    expect(store.v3.queryEpisodes({ kind: 'supersession', workspaceId: String(wsId) })).toHaveLength(1)

    await store.forget(corrected.id)
    expect(store.get(corrected.id, view)).toBeUndefined()
    expect(store.history(view).find(r => r.id === corrected.id)?.status).toBe('deleted')
    expect(store.isTombstonedText('纠偏事实：用户对花生并不过敏且经常吃花生酱', corrected.scope, {
      sessionId: String(view.sessionId),
      workspaceId: String(wsId),
    })).toBe(true)
  })

  it('Graft 2 in tools: avenlo_memory_correct defaults to correct and validates optional quote', async () => {
    const dir = await makeTempDir()
    const { ctx, agent, adapter } = await mountConsolidationAgent(dir, 'graft2-tools', true)
    const q = ctx.get('userQuestions')
    if (q !== undefined) {
      vi.spyOn(q, 'ask').mockImplementation(async req => ({
        answers: req.questions.map(item => ({ id: item.id, selected: [item.options?.[0]?.label ?? '保存记忆'] })),
      }))
    }

    const sendWithTool = async (userText: string, toolName: string, buildArgs: () => object) => {
      adapter.pendingTool = { name: toolName, args: buildArgs }
      agent.followup(createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }))
      await agent.whenIdle()
      return agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')?.data.message
    }

    const badQuoteRes = await sendWithTool('记住我喜欢喝绿茶', 'avenlo_memory_remember', () => ({
      category: 'user_fact',
      text: '喜欢喝绿茶',
      detail: '用户偏好',
      nature: 'reported',
      quote: '喜欢喝黑咖啡',
    }))
    expect(badQuoteRes?.isError).toBe(true)

    const goodRes = await sendWithTool('记住我喜欢喝龙井绿茶', 'avenlo_memory_remember', () => ({
      category: 'user_fact',
      text: '喜欢喝龙井绿茶',
      detail: '用户偏好',
      nature: 'reported',
      quote: '喜欢喝龙井绿茶',
    }))
    expect(goodRes?.isError).not.toBe(true)
    const goodText = goodRes?.content.map(c => (c.type === 'text' ? c.text : '')).join('') ?? ''
    const savedId = (JSON.parse(goodText) as { record?: { id?: string } }).record?.id
    expect(savedId).toBeTruthy()
    if (savedId === undefined) return

    const correctRes = await sendWithTool('错了，我不喝龙井，其实我只喝铁观音', 'avenlo_memory_correct', () => ({
      category: 'user_fact',
      text: '只喝铁观音',
      detail: '纠偏',
      nature: 'reported',
      replaces: savedId,
      quote: '其实我只喝铁观音',
    }))
    expect(correctRes?.isError).not.toBe(true)

    const searchOld = await ctx.tools.execute({
      callId: ToolCallId('graft-search-old'),
      name: 'avenlo_memory_search',
      arguments: { query: '龙井绿茶' },
      agent,
      signal: new AbortController().signal,
    })
    const searchText = searchOld.content.map(c => (c.type === 'text' ? c.text : '')).join('')
    expect(searchText).not.toContain('龙井绿茶')
  })

  it('Graft 3: rejects stale guarded writes after forget, incognito lens, revertWrite, muteRecord, and rev drift', async () => {
    const dir = await makeTempDir()
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sessionId = SessionId('occ-sess')
    const wsId = WorkspaceId('ws-occ')
    const view: MemoryView = { sessionId, workspaceId: wsId }

    const base = (await store.remember({
      category: 'user_fact',
      text: '项目默认端口为 3000',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [1], detail: 'seed', nature: 'reported' },
    }, view)).record
    expect(base).toBeDefined()
    if (base === undefined) return

    const snapIncognito = captureStoreWriteGateSnapshot(store)
    store.setSessionLens(sessionId, 'incognito')
    expect(store.policyEpoch).toBeGreaterThan(snapIncognito.policyEpoch)
    const staleIncognito = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '隐身模式切换后的在途巩固',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId, seqs: [2], detail: 'bg', nature: 'reported' },
      }, view, undefined, { expectedRev: gate.expectedRev, policyEpoch: gate.policyEpoch }),
      snapIncognito,
    )
    expect(staleIncognito).toMatchObject({ state: 'stale', reason: 'policy-epoch-mismatch' })
    expect(store.listApproved(view).some(r => r.text.includes('隐身模式切换后'))).toBe(false)

    store.setSessionLens(sessionId, 'full')
    const snapMute = captureStoreWriteGateSnapshot(store)
    store.muteRecordForSession(sessionId, base.id)
    const staleMute = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '静音后的在途写入',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId, seqs: [3], detail: 'bg', nature: 'reported' },
      }, view, undefined, { expectedRev: gate.expectedRev, policyEpoch: gate.policyEpoch }),
      snapMute,
    )
    expect(staleMute).toMatchObject({ state: 'stale', reason: 'policy-epoch-mismatch' })

    const snapForget = captureStoreWriteGateSnapshot(store)
    await store.forget(base.id)
    await expect(store.remember({
      category: 'user_fact',
      text: '遗忘后的滞后巩固',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [4], detail: 'bg', nature: 'reported' },
    }, view, undefined, {
      expectedRev: snapForget.expectedRev,
      policyEpoch: snapForget.policyEpoch,
    })).rejects.toBeInstanceOf(WriteGateStaleError)

    const tempRec = (await store.remember({
      category: 'user_fact',
      text: '准备撤回的记忆条目',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [5], detail: 'seed', nature: 'reported' },
    }, view)).record
    expect(tempRec).toBeDefined()
    if (tempRec === undefined) return
    const snapRevert = captureStoreWriteGateSnapshot(store)
    await store.revertWrite(tempRec.id, view)
    const staleRevert = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '撤回后的在途巩固',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId, seqs: [6], detail: 'bg', nature: 'reported' },
      }, view, undefined, { expectedRev: gate.expectedRev, policyEpoch: gate.policyEpoch }),
      snapRevert,
    )
    expect(staleRevert).toMatchObject({ state: 'stale', reason: 'policy-epoch-mismatch' })

    const snapRev = captureStoreWriteGateSnapshot(store)
    await store.remember({
      category: 'user_fact',
      text: '并发抢先提交的一条记忆',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId, seqs: [7], detail: 'interactive', nature: 'reported' },
    }, view)
    const staleRev = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '基于过期 rev 的在途写入',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId, seqs: [8], detail: 'bg', nature: 'reported' },
      }, view, undefined, { expectedRev: gate.expectedRev, policyEpoch: gate.policyEpoch }),
      snapRev,
    )
    expect(staleRev).toMatchObject({ state: 'stale', reason: 'rev-drift' })
    expect(store.listApproved(view).some(r => r.text.includes('基于过期 rev'))).toBe(false)

    const consolidDir = await makeTempDir('avenlo-graft-inflight-')
    const { ctx, agent } = await mountConsolidationAgent(consolidDir, 'graft3-inflight')
    const store2 = await MemoryStore.open(join(consolidDir, 'avenlo', 'memory'))
    cleanups.push(() => { store2.close() })
    const sSeq = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我习惯早晨先喝一杯美式黑咖啡再开始写代码' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await store2.recordUserCue(agent.session.id, sSeq, '我习惯早晨先喝一杯美式黑咖啡再开始写代码')
    await store2.idle()
    const events = agent.session.snapshotEvents()
    vi.spyOn(agent, 'tryGenerateEphemeral').mockImplementation(async () => {
      store2.setSessionLens(agent.session.id, 'incognito')
      return {
        kind: 'text',
        text: JSON.stringify([{
          category: 'user_fact',
          text: '习惯早晨喝美式黑咖啡',
          seqs: [sSeq],
          quote: '早晨先喝一杯美式黑咖啡',
          scope: 'global',
        }]),
      }
    })
    const inflightRes = await consolidateCues({
      ctx,
      store: store2,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({ events, [Symbol.dispose]() {} }),
    })
    expect(inflightRes.skippedReason).toBe('stale-write-gate')
    expect(inflightRes.committed).toEqual([])
    expect(store2.listApproved({ sessionId: agent.session.id })).toEqual([])
  })

  it('Graft 4: enforces budget ledger atomicity, idempotent creditId, background cap, and KV-cache prefix parity', async () => {
    const sqlite = new DatabaseSync(':memory:')
    cleanups.push(() => { sqlite.close() })
    const ledger = new BudgetLedger({ db: sqlite })
    const g1 = ledger.grant('win-daily', 150, 200, 'req-1')
    const g1Dup = ledger.grant('win-daily', 150, 200, 'req-1')
    expect(g1).toMatchObject({ applied: true, granted: 150, remaining: 150 })
    expect(g1Dup).toMatchObject({ applied: false, granted: 150, remaining: 150 })

    const r1 = ledger.reserve('win-daily', 100, 'call-1')
    const r1Retry = ledger.reserve('win-daily', 100, 'call-1')
    const r2Blocked = ledger.reserve('win-daily', 60, 'call-2')
    ledger.grant('win-daily', 100, 200, 'req-2')
    const r2RetryAfterTopUp = ledger.reserve('win-daily', 60, 'call-2')
    expect(r1).toMatchObject({ allowed: true, deduplicated: false, used: 100, remaining: 50 })
    expect(r1Retry).toMatchObject({ allowed: true, deduplicated: true, used: 100, remaining: 50 })
    expect(r2Blocked).toMatchObject({ allowed: false, deduplicated: false, used: 100, remaining: 50 })
    expect(r2RetryAfterTopUp).toMatchObject({ allowed: true, deduplicated: false, used: 160, remaining: 40 })
    expect(ledger.getBudgetSnapshot('win-daily')).toMatchObject({
      backend: 'sqlite',
      windows: [{ window: 'win-daily', granted: 200, used: 160, remaining: 40 }],
    })

    const memLedger = new BudgetLedger({ inMemoryOnly: true })
    memLedger.grant('win-mem', 50, 50, 'm-1')
    expect(memLedger.reserve('win-mem', 30, 'm-call-1')).toMatchObject({ allowed: true, remaining: 20 })
    expect(memLedger.reserve('win-mem', 30, 'm-call-1')).toMatchObject({ allowed: true, deduplicated: true, remaining: 20 })
    expect(memLedger.reserve('win-mem', 30, 'm-call-2')).toMatchObject({ allowed: false, remaining: 20 })

    const dir = await makeTempDir('avenlo-bg-cap-')
    const { ctx, agent } = await mountConsolidationAgent(dir, 'graft4-bg-cap')
    const memDir = join(dir, 'avenlo', 'memory')
    const store = await MemoryStore.open(memDir)
    cleanups.push(() => { store.close() })
    await store.remember({
      category: 'user_fact',
      text: '需要索引的一条长期偏好记忆：喜欢手冲瑰夏咖啡',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [1], detail: 'seed', nature: 'reported' },
    }, { sessionId: agent.session.id })

    const storeLedger = getOrCreateStoreBudgetLedger(memDir)
    const oneBgCost = estimateMemoryTokenCount('short bg prompt') + 1_024
    storeLedger.grant(DEFAULT_BACKGROUND_BUDGET_WINDOW, oneBgCost, oneBgCost, 'bg-cap-grant')
    configureBackgroundBudgetLedger(storeLedger)

    const ephSpy = vi.spyOn(agent, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: '[]' })
    const sig = new AbortController().signal
    expect(await tryBackgroundText(ctx, agent, 'short bg prompt', sig)).toBe('[]')
    expect(await tryBackgroundText(ctx, agent, 'short bg prompt', sig)).toBeUndefined()
    expect(ephSpy).toHaveBeenCalledTimes(1)

    const enrichRes = await enrichMemoryCardsWithModel({
      ctx,
      agent,
      store,
      view: { sessionId: agent.session.id },
      signal: sig,
    })
    expect(enrichRes.enriched).toBe(0)
    expect(ephSpy).toHaveBeenCalledTimes(1)

    configureBackgroundBudgetLedger(undefined)
    const budgeted = budgetDynamicPreStepBlocks({
      coreUpdateBlock: '<memory_update>\n以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：A；B\n</memory_update>',
      recalledBlock: '<recalled_memory>\n- item1 长正文测试截断\n- item2 第二条回忆超预算应裁剪\n</recalled_memory>',
      maxTurnTokens: 85,
    })
    expect(budgeted.trimmed).toBe(true)
    expect(budgeted.totalTokens).toBeLessThanOrEqual(85)
    expect(budgeted.coreUpdateBlock).toContain('<memory_update>')

    const kvDir = await makeTempDir('avenlo-kv-graft-')
    const { ctx: kvCtx, agent: kvAgent, adapter } = await mountConsolidationAgent(kvDir, 'graft4-kv-root', true)

    const sendKVTurn = async (text: string) => {
      kvAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await kvAgent.whenIdle()
    }

    const kvSig = new AbortController().signal
    await kvCtx.avenloMemoryUi.remember(kvAgent, '工作区统一使用 pnpm 管理包依赖', 'user_fact', 'global', undefined, kvSig)
    await kvCtx.avenloMemoryUi.remember(
      kvAgent,
      '深度调试 Rust async 运行时使用 tokio-console',
      'user_fact',
      'global',
      undefined,
      kvSig,
    )
    await sendKVTurn('你好，帮我查下依赖管理约定')
    const frozenCore1 = extractCoreBlock(adapter.requests.at(-1)!)
    expect(frozenCore1).toBeDefined()

    configureTurnDynamicTokenBudget(18)
    await sendKVTurn('帮我回忆一下 Rust async 运行时调试工具')
    const req2 = adapter.requests.at(-1)!
    expect(extractCoreBlock(req2)).toBe(frozenCore1)
    const req2DynMsgs = req2.messages.filter(m =>
      m.content.some(b => b.type === 'text' && b.text.includes('<recalled_memory>')))
    expect(req2DynMsgs).toHaveLength(0)
  })

  it('Audit #06: enforces sourceIds<->seqs closure, seq-scoped verbatim quote, and allowedSeqs whitelist', async () => {
    const decoded = decodeStrictBatchDecisions(JSON.stringify([
      {
        category: 'user_fact',
        text: '引用错配测试（sourceIds 指向 seq 2 但 seqs 仅含 1）',
        seqs: [1],
        sourceIds: ['sess#2'],
        quote: '晚上常喝洋甘菊茶',
      },
      {
        category: 'user_fact',
        text: '越 seq 原话摘录测试（seqs=[1] 却摘录 cue 2 原文）',
        seqs: [1],
        sourceIds: ['sess#1'],
        quote: '晚上常喝洋甘菊茶',
      },
      {
        category: 'user_fact',
        text: '无 sourceIds 仍禁止跨 seq 借用他句原文',
        seqs: [1],
        quote: '晚上常喝洋甘菊茶',
      },
      {
        category: 'user_fact',
        text: '未命中任何批内文本的 seq 应拒绝 quote',
        seqs: [3],
        quote: '早上只喝冰美式',
      },
      {
        category: 'user_fact',
        text: '超出 allowedSeqs 白名单测试',
        seqs: [99],
      },
      {
        category: 'user_fact',
        text: '同 seq 对应正文逐字命中应放行',
        seqs: [1],
        sourceIds: ['sess#1'],
        quote: '早上只喝冰美式',
      },
    ]), {
      sources: [
        { id: 'sess#1', seq: 1, text: '我平时早上只喝冰美式咖啡' },
        { id: 'sess#2', seq: 2, text: '我一般晚上常喝洋甘菊茶助眠' },
      ],
      allowedSourceIds: new Set(['sess#1', 'sess#2', '1', '2', '3']),
      allowedSeqs: new Set([1, 2, 3]),
      maxCandidates: 10,
    })

    expect(decoded.ok).toBe(true)
    expect(decoded.accepted.map(item => item.text)).toEqual(['同 seq 对应正文逐字命中应放行'])
    expect(decoded.rejected.map(item => ({ reason: item.reason, seqs: item.seqs }))).toEqual([
      { reason: 'source-seq-mismatch', seqs: [1] },
      { reason: 'non-verbatim-quote', seqs: [1] },
      { reason: 'non-verbatim-quote', seqs: [1] },
      { reason: 'non-verbatim-quote', seqs: [3] },
      { reason: 'out-of-batch-seq', seqs: [99] },
    ])

    const dir = await makeTempDir('avenlo-audit06-')
    const { ctx, agent } = await mountConsolidationAgent(dir, 'audit06-root')
    const store = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })
    const s1 = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时写后端服务统一用 TypeScript 开发' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const s2 = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时写前端组件偏好 Vitest 做单元测试' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await store.recordUserCue(agent.session.id, s1, '我平时写后端服务统一用 TypeScript 开发')
    await store.recordUserCue(agent.session.id, s2, '我平时写前端组件偏好 Vitest 做单元测试')
    await store.idle()

    const events = agent.session.snapshotEvents()
    vi.spyOn(agent, 'tryGenerateEphemeral').mockResolvedValueOnce({
      kind: 'text',
      text: JSON.stringify([
        {
          category: 'user_fact',
          text: '写后端服务统一用 TypeScript 开发',
          seqs: [s1],
          sourceIds: [`${agent.session.id}#${String(s2)}`],
          quote: '偏好 Vitest 做单元测试',
          scope: 'global',
        },
        {
          category: 'user_fact',
          text: '越界 seq 测试',
          seqs: [s2 + 100],
          scope: 'global',
        },
      ]),
    })
    const res = await consolidateCues({
      ctx,
      store,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({ events, [Symbol.dispose]() {} }),
    })
    expect(res.skippedReason).toBe('candidates-rejected')
    expect(res.committed).toEqual([])
    expect(store.listApproved({ sessionId: agent.session.id })).toEqual([])
    expect(store.listUnconsolidatedCues(agent.session.id).map(c => c.seq)).toEqual([s1, s2])
  })

  it('Audit #07: MemoryUiRemote.correctWithIntent preserves correct vs change end-to-end while legacy correct remains change', async () => {
    const dir = await makeTempDir('avenlo-audit07-')
    const { ctx, agent } = await mountConsolidationAgent(dir, 'audit07-root')
    const store = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })
    const askMock = vi.fn(async (req: { questions: readonly { id: string; options?: readonly { label: string }[] }[] }) => ({
      answers: req.questions.map(q => ({ id: q.id, selected: [q.options?.[0]?.label ?? '保存记忆'] })),
    }))
    const host = new MemoryHost(store, askMock)
    const lifetime = new AbortController()
    cleanups.push(() => { lifetime.abort() })
    const ui = new MemoryUiRemote(ctx, store, host, lifetime.signal)
    const sig = new AbortController().signal
    const view: MemoryView = { sessionId: agent.session.id }

    const seedWrong = (await store.remember({
      category: 'user_fact',
      text: '错误记录：用户对海鲜严重过敏',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [1], detail: 'misheard', nature: 'reported' },
    }, view)).record
    const seedChange = (await store.remember({
      category: 'user_fact',
      text: '平时主力编辑器使用 Vim',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [2], detail: 'user', nature: 'reported' },
    }, view)).record
    const seedLegacy = (await store.remember({
      category: 'user_fact',
      text: '喝美式咖啡偏好冷萃',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [3], detail: 'user', nature: 'reported' },
    }, view)).record
    if (seedWrong === undefined || seedChange === undefined || seedLegacy === undefined) {
      throw new Error('expected seed records')
    }
    expect(store.v3.queryEpisodes({ query: '海鲜严重过敏' })).toHaveLength(1)

    const correctedRes = await ui.correctWithIntent(
      agent,
      seedWrong.id,
      '纠偏事实：用户对海鲜不过敏且常吃清蒸鱼',
      undefined,
      'correct',
      sig,
    )
    if ('cancelled' in correctedRes || correctedRes.record === undefined) throw new Error('expected corrected record')
    const oldWrongAfter = store.history(view).find(r => r.id === seedWrong.id)
    expect(oldWrongAfter?.status).toBe('invalidated')
    expect(oldWrongAfter?.invalidatedBy).toBe(correctedRes.record.id)
    expect(oldWrongAfter?.supersededBy).toBeUndefined()
    expect(oldWrongAfter?.supersededAt).toBeUndefined()
    expect(store.v3.queryEpisodes({ query: '海鲜严重过敏' })).toHaveLength(0)
    expect(store.v3.queryEpisodes({ kind: 'supersession' })).toHaveLength(0)

    const changedRes = await ui.correctWithIntent(
      agent,
      seedChange.id,
      '现在主力编辑器改用 Cursor',
      undefined,
      'change',
      sig,
    )
    if ('cancelled' in changedRes || changedRes.record === undefined) throw new Error('expected changed record')
    const oldChangeAfter = store.history(view).find(r => r.id === seedChange.id)
    expect(oldChangeAfter?.status).toBe('superseded')
    expect(oldChangeAfter?.supersededBy).toBe(changedRes.record.id)
    expect(oldChangeAfter?.supersededAt).toBeDefined()
    expect(store.v3.queryEpisodes({ kind: 'supersession' })).toHaveLength(1)

    const legacyRes = await ui.correct(agent, seedLegacy.id, '喝美式咖啡改偏好热手冲', undefined, sig)
    if ('cancelled' in legacyRes || legacyRes.record === undefined) throw new Error('expected legacy correction')
    expect(store.history(view).find(r => r.id === seedLegacy.id)?.status).toBe('superseded')
    expect(store.v3.queryEpisodes({ kind: 'supersession' })).toHaveLength(2)

    // Sensitive correction via correctWithIntent also routes through host.write preserving 'correct' intent
    const sensRes = await ui.correctWithIntent(
      agent,
      correctedRes.record.id,
      '纠偏事实：我患有高血压需要清淡饮食，不对海鲜过敏',
      undefined,
      'correct',
      sig,
    )
    expect(askMock).toHaveBeenCalledTimes(1)
    if ('cancelled' in sensRes || sensRes.record === undefined) throw new Error('expected sensitive corrected record')
    expect(store.history(view).find(r => r.id === correctedRes.record?.id)?.status).toBe('invalidated')
    expect(store.v3.queryEpisodes({ query: '清蒸鱼' })).toHaveLength(0)
  })

  it('Audit #08: pure reinforce_existing consumes cues once without double-reinforcing; mixed batch retains failed seqs', async () => {
    const dir = await makeTempDir('avenlo-audit08-')
    const { ctx, agent } = await mountConsolidationAgent(dir, 'audit08-root')
    const store = await MemoryStore.open(join(dir, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })
    const view: MemoryView = { sessionId: agent.session.id }

    const existing = (await store.remember({
      category: 'user_fact',
      text: '平时写后端服务统一使用 TypeScript 和 pnpm 管理依赖',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [0], detail: 'seed', nature: 'reported' },
    }, view)).record
    if (existing === undefined) throw new Error('expected existing record')
    const initialReuse = existing.reuseCount ?? existing.useCount

    const sReinforce = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时写后端服务统一使用 TypeScript 和 pnpm 管理依赖' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await store.recordUserCue(agent.session.id, sReinforce, '我平时写后端服务统一使用 TypeScript 和 pnpm 管理依赖')
    await store.idle()

    const ephSpy = vi.spyOn(agent, 'tryGenerateEphemeral').mockResolvedValueOnce({
      kind: 'text',
      text: JSON.stringify([{
        category: 'user_fact',
        text: '平时写后端服务统一使用 TypeScript 和 pnpm 管理依赖',
        seqs: [sReinforce],
        quote: '写后端服务统一使用 TypeScript 和 pnpm 管理依赖',
        scope: 'global',
      }]),
    })
    const sig = new AbortController().signal
    const firstRun = await consolidateCues({
      ctx,
      store,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    expect(firstRun.skippedReason).toBeUndefined()
    expect(store.listUnconsolidatedCues(agent.session.id)).toEqual([])
    expect(store.get(existing.id, view)?.reuseCount).toBe(initialReuse + 1)

    const replayRun = await consolidateCues({
      ctx,
      store,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    expect(replayRun.skippedReason).toBe('no-unconsolidated-cues')
    expect(store.get(existing.id, view)?.reuseCount).toBe(initialReuse + 1)
    expect(ephSpy).toHaveBeenCalledTimes(1)

    // Mixed batch: valid cue A succeeds and is consumed; decoder-rejected cue B stays unconsolidated
    const sGood = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我习惯每周六上午去图书馆看技术书籍' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const sBad = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时晚上喜欢喝热红茶看纪录片' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await store.recordUserCue(agent.session.id, sGood, '我习惯每周六上午去图书馆看技术书籍')
    await store.recordUserCue(agent.session.id, sBad, '我平时晚上喜欢喝热红茶看纪录片')
    await store.idle()

    ephSpy.mockResolvedValueOnce({
      kind: 'text',
      text: JSON.stringify([
        {
          category: 'user_fact',
          text: '每周六上午习惯去图书馆看技术书籍',
          seqs: [sGood],
          quote: '每周六上午去图书馆看技术书籍',
          scope: 'global',
        },
        {
          category: 'user_fact',
          text: '晚上喜欢喝冰可乐打游戏',
          seqs: [sBad],
          quote: '根本没说过的假引文',
          scope: 'global',
        },
      ]),
    })
    const mixedRun = await consolidateCues({
      ctx,
      store,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    expect(mixedRun.skippedReason).toBeUndefined()
    expect(mixedRun.committed.map(c => c.text)).toEqual(['每周六上午习惯去图书馆看技术书籍'])
    expect(store.listUnconsolidatedCues(agent.session.id).map(c => c.seq)).toEqual([sBad])
  })

  it('Audit #11: target-scoped OCC permits concurrent unrelated commits while rejecting same-target drift and policyEpoch bumps', async () => {
    const dir = await makeTempDir('avenlo-audit11-occ-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sessionId = SessionId('audit11-sess')
    const view: MemoryView = { sessionId }

    const targetA = (await store.remember({
      category: 'user_fact',
      text: '数据库首选 PostgreSQL',
      scope: { kind: 'global' },
      source: { sessionId, seqs: [1], detail: 'seed-a', nature: 'reported' },
    }, view)).record!
    const targetB = (await store.remember({
      category: 'user_fact',
      text: '测试框架首选 Vitest',
      scope: { kind: 'global' },
      source: { sessionId, seqs: [2], detail: 'seed-b', nature: 'reported' },
    }, view)).record!

    const baseGate = captureStoreWriteGateSnapshot(store)
    const activeBefore = store.listApproved(view)
    const gateA = buildTargetScopedWriteGate(baseGate, activeBefore, [targetA.id])
    const gateB = buildTargetScopedWriteGate(baseGate, activeBefore, [targetB.id])
    const gateNew = buildTargetScopedWriteGate(baseGate, activeBefore, [])

    // Concurrent unrelated write bumps global commitSeq
    await store.remember({
      category: 'user_fact',
      text: '构建工具使用 tsdown',
      scope: { kind: 'global' },
      source: { sessionId, seqs: [3], detail: 'unrelated', nature: 'reported' },
    }, view)
    expect(store.getCommitSeq()).toBeGreaterThan(baseGate.expectedRev)
    expect(verifyStoreWriteGateBeforeAsyncCommit(store, gateA)).toEqual({ ok: true })

    // Target-scoped write for untouched targetA SUCCEEDS despite global commitSeq drift
    const resA = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '数据库统一使用 PostgreSQL 17',
        replaces: targetA.id,
        scope: { kind: 'global' },
        source: { sessionId, seqs: [4], detail: 'update-a', nature: 'reported' },
      }, view, undefined, { writeGate: gate, confirmed: true, approval: 'occ-test' }),
      gateA,
    )
    expect(resA).toMatchObject({ state: 'active' })

    // Independent brand-new fact gateNew ALSO succeeds
    const resNew = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '容器化编排使用 Docker Compose',
        scope: { kind: 'global' },
        source: { sessionId, seqs: [5], detail: 'new', nature: 'reported' },
      }, view, undefined, { writeGate: gate, confirmed: true, approval: 'occ-test' }),
      gateNew,
    )
    expect(resNew).toMatchObject({ state: 'active' })

    // Concurrent replacement of targetB causes gateB to reject with rev-drift
    await store.correct({
      category: 'user_fact',
      text: '测试框架改用 node:test',
      replaces: targetB.id,
      scope: { kind: 'global' },
      source: { sessionId, seqs: [6], detail: 'race-b', nature: 'reported' },
    }, view)
    const staleB = await commitWithWriteGate(
      gate => store.remember({
        category: 'user_fact',
        text: '滞后的 targetB 写入',
        replaces: targetB.id,
        scope: { kind: 'global' },
        source: { sessionId, seqs: [7], detail: 'stale-b', nature: 'reported' },
      }, view, undefined, { writeGate: gate, confirmed: true, approval: 'occ-test' }),
      gateB,
    )
    expect(staleB).toMatchObject({ state: 'stale', reason: 'rev-drift' })

    // PolicyEpoch bump (forget / incognito) STILL rejects any target-scoped gate inside the lock
    const freshGate = buildTargetScopedWriteGate(captureStoreWriteGateSnapshot(store), store.listApproved(view), [])
    store.setSessionLens(sessionId, 'incognito')
    let caughtPolicyErr: unknown
    try {
      checkWriteGateSync(freshGate, store.getCommitSeq(), store.getCommitSeq(), { records: store.listApproved(view) }, store.policyEpoch)
    } catch (error: unknown) {
      caughtPolicyErr = error
    }
    expect(caughtPolicyErr).toBeInstanceOf(WriteGateStaleError)
    expect(caughtPolicyErr).toMatchObject({ reason: 'policy-epoch-mismatch' })

    // End-to-end consolidateCues: unrelated concurrent write during LLM call does NOT abort consolidation,
    // while same-target concurrent mutation DOES abort with stale-write-gate.
    const consolidDir = await makeTempDir('avenlo-audit11-e2e-')
    const { ctx, agent } = await mountConsolidationAgent(consolidDir, 'audit11-e2e')
    const e2eStore = await MemoryStore.open(join(consolidDir, 'avenlo', 'memory'))
    cleanups.push(() => { e2eStore.close() })
    const e2eView: MemoryView = { sessionId: agent.session.id }

    const sNew = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时每天早上跑步五公里锻炼身体' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await e2eStore.recordUserCue(agent.session.id, sNew, '我平时每天早上跑步五公里锻炼身体')
    await e2eStore.idle()

    const eph = vi.spyOn(agent, 'tryGenerateEphemeral').mockImplementationOnce(async () => {
      await e2eStore.remember({
        category: 'user_fact',
        text: '无关并发事实：系统时区设为 Asia/Shanghai',
        scope: { kind: 'global' },
        source: { sessionId: agent.session.id, seqs: [901], detail: 'concurrent', nature: 'reported' },
      }, e2eView)
      return {
        kind: 'text',
        text: JSON.stringify([{
          category: 'user_fact',
          text: '每天早上坚持跑步五公里锻炼身体',
          seqs: [sNew],
          quote: '每天早上跑步五公里锻炼身体',
          scope: 'global',
        }]),
      }
    })
    const okRes = await consolidateCues({
      ctx,
      store: e2eStore,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    expect(okRes.skippedReason).toBeUndefined()
    expect(okRes.committed.map(c => c.text)).toEqual(['每天早上坚持跑步五公里锻炼身体'])

    // Now test same-target concurrent mutation during tryGenerateEphemeral -> stale-write-gate
    const targetRec = (await e2eStore.remember({
      category: 'user_fact',
      text: '平时喝茶只喝龙井绿茶',
      scope: { kind: 'global' },
      source: { sessionId: agent.session.id, seqs: [902], detail: 'seed-target', nature: 'reported' },
    }, e2eView)).record!
    const sTarget = agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时喝茶只喝龙井绿茶' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    await e2eStore.recordUserCue(agent.session.id, sTarget, '我平时喝茶只喝龙井绿茶')
    await e2eStore.idle()

    eph.mockImplementationOnce(async () => {
      await e2eStore.correct({
        category: 'user_fact',
        text: '平时改喝岩茶大红袍',
        replaces: targetRec.id,
        scope: { kind: 'global' },
        source: { sessionId: agent.session.id, seqs: [903], detail: 'concurrent-race', nature: 'reported' },
      }, e2eView)
      return {
        kind: 'text',
        text: JSON.stringify([{
          category: 'user_fact',
          text: '平时喝茶只喝龙井绿茶',
          seqs: [sTarget],
          quote: '喝茶只喝龙井绿茶',
          scope: 'global',
        }]),
      }
    })
    const staleRes = await consolidateCues({
      ctx,
      store: e2eStore,
      sessionId: agent.session.id,
      trigger: 'manual',
      signal: new AbortController().signal,
      observe: async () => ({ events: agent.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })
    expect(staleRes.skippedReason).toBe('stale-write-gate')
  })
})
