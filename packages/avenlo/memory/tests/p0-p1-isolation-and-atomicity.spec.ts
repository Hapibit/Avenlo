import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import * as memoryPlugin from '../src/index.ts'
import { getOwnerMemoryUi } from './memory-test-helpers.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { openCoreDb } from '../src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx } from '../src/core-memory-dao.ts'
import { MemoryStore } from '../src/store.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'
import { renderStableWithFrozenCoreText } from '../src/store-context.ts'
import { detectScopedHitContradictions } from '../src/store-health.ts'
import type { MemoryView } from '../src/types.ts'

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractLatestRuntimeContextText(req: GenerateOptions): string | undefined {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const msg = req.messages[i]
    if (msg?.source?.kind !== 'runtime-context') continue
    return msg.content
      .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text')
      .map(block => block.text)
      .join('\n')
  }
  return undefined
}

function extractLatestCoreBlock(req: GenerateOptions): string | undefined {
  const latestRuntimeCtx = extractLatestRuntimeContextText(req)
  if (latestRuntimeCtx === undefined) return undefined
  const match = /<core_memory>[\s\S]*?<\/core_memory>/u.exec(latestRuntimeCtx)
  return match?.[0]
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

async function makeTempDir(prefix = 'avenlo-p0p1-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo'))
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo'))
    closeEpisodicTimelineDb(dir)
    closeEpisodicTimelineDb(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) throw new Error('unexpected cleanup path')
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  return dir
}

describe('memory P0/P1 isolation, forget atomicity, and scoped pre-step contradiction regressions', () => {
  it('[P0-2] immediately stops injecting frozen <core_memory> when an already-committed session switches to incognito', async () => {
    const home = await makeTempDir('avenlo-p0-2-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSessionId = SessionId('sess-p0-2-incognito')
    const agent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    const sendTurn = async (text: string): Promise<GenerateOptions> => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: `inc-${agent.session.seq}` },
      }))
      await agent.whenIdle()
      return adapter.requests.at(-1)!
    }

    const savedA = await ui.remember(agent, '叫我阿林', 'user_fact', 'global', undefined, sig)
    const savedB = await ui.remember(agent, '写代码默认用双空格缩进', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in savedA || savedA.record === undefined || 'cancelled' in savedB || savedB.record === undefined) {
      throw new Error('expected saved core records')
    }

    // Turn 1: commits baseline frozen <core_memory>
    const req1 = await sendTurn('你好，准备开始')
    const frozenCore = extractLatestCoreBlock(req1)
    expect(frozenCore).toBeDefined()
    if (frozenCore === undefined) throw new Error('expected frozen core')
    expect(frozenCore).toContain('叫我阿林')
    expect(frozenCore).toContain('双空格缩进')

    // Direct store-level and pure-helper frozen-core renderers MUST also refuse incognito
    const directStore = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(() => { directStore.close() })
    const incognitoDirect = directStore.renderStableWithFrozenCore(
      rootSessionId,
      new Set(),
      { sessionId: rootSessionId, lens: 'incognito' },
      frozenCore,
      4096,
    )
    expect(incognitoDirect).toBe('')
    const pureHelperResult = renderStableWithFrozenCoreText({
      frozenCoreText: frozenCore,
      maxBytes: 4096,
      lens: 'incognito',
      renderRecent: () => '<recent_memory>should not appear</recent_memory>',
      renderFallbackStable: () => frozenCore,
    })
    expect(pureHelperResult).toBe('')

    // Switch committed session to incognito before Turn 2
    const beforeTurn2Nodes = agent.session.surface.nodes.length
    await ui.setSessionLens(agent, 'incognito', sig)
    const req2 = await sendTurn('继续聊聊刚才的项目')
    expect(extractLatestCoreBlock(req2)).toBeUndefined()
    expect(extractLatestRuntimeContextText(req2)).toContain('Current runtime context: none')
    const newTurn2Events = JSON.stringify(
      agent.session.surface.nodes.slice(beforeTurn2Nodes).map(seq => agent.session.eventAt(seq)),
    )
    expect(newTurn2Events).not.toContain('<core_memory>')
    expect(newTurn2Events).not.toContain('叫我阿林')
    expect(newTurn2Events).not.toContain('双空格缩进')
    expect(newTurn2Events).not.toContain('<memory_invalidation>')
    expect(newTurn2Events).toContain('<memory_policy>')

    // Turn 3 while still incognito: still zero <core_memory> and no duplicate policy spam
    const beforeTurn3Nodes = agent.session.surface.nodes.length
    const req3 = await sendTurn('再帮我看一眼接口设计')
    expect(extractLatestCoreBlock(req3)).toBeUndefined()
    const newTurn3Events = JSON.stringify(
      agent.session.surface.nodes.slice(beforeTurn3Nodes).map(seq => agent.session.eventAt(seq)),
    )
    expect(newTurn3Events).not.toContain('<core_memory>')
    expect(newTurn3Events).not.toContain('<memory_policy>')

    // Forget savedA while in incognito, then return to full -> Turn 4 cleanly rebuilds without savedA
    await ui.forget(agent, [savedA.record.id], sig)
    await ui.setSessionLens(agent, 'full', sig)
    const req4 = await sendTurn('继续')
    const rebuiltCore = extractLatestCoreBlock(req4)
    expect(rebuiltCore).toBeDefined()
    expect(rebuiltCore).not.toContain('叫我阿林')
    expect(rebuiltCore).toContain('双空格缩进')
  })

  it('[P0-3] enforces session isolation, workspace lens, incognito lens, and mutedIds in queryHistoricalContext', async () => {
    const dir = await makeTempDir('avenlo-p0-3-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const ws1 = WorkspaceId('ws-iso-1')
    const ws2 = WorkspaceId('ws-iso-2')
    const sessA = SessionId('sess-iso-A')
    const sessB = SessionId('sess-iso-B')
    const viewA: MemoryView = { sessionId: sessA, workspaceId: ws1 }

    const sessionOnlyRec = (await store.remember({
      category: 'user_fact',
      text: '以前我在东京新宿出差时住过京王广场酒店',
      scope: { kind: 'session', sessionId: sessA },
      source: { sessionId: sessA, seqs: [1], detail: 'session-only', nature: 'reported' },
    }, viewA)).record!
    const wsRec = (await store.remember({
      category: 'user_fact',
      text: '以前本仓库打包工具使用过 Webpack 四代方案',
      scope: { kind: 'workspace', workspaceId: ws1 },
      source: { sessionId: sessA, seqs: [2], detail: 'ws-only', nature: 'reported' },
    }, viewA)).record!
    const globalRec = (await store.remember({
      category: 'user_fact',
      text: '以前我每天早上都喝手冲耶加雪菲咖啡',
      scope: { kind: 'global' },
      source: { sessionId: sessA, seqs: [3], detail: 'global', nature: 'reported' },
    }, viewA)).record!
    const mutedWsRec = (await store.remember({
      category: 'user_fact',
      text: '以前团队每周五下午都会做数据库慢查询复盘',
      scope: { kind: 'workspace', workspaceId: ws1 },
      source: { sessionId: sessA, seqs: [4], detail: 'muted-ws', nature: 'reported' },
    }, viewA)).record!

    // Also append a direct session-scoped episode with no memoryIds to verify session filtering without memoryIds
    store.v3.episodic.appendEpisode({
      kind: 'turn',
      summary: '以前在新宿站南口迷路找过拉面店',
      sessionId: String(sessA),
    })

    // 1. Session isolation: sessB in same workspace ws1 MUST NOT see sessA's session-scoped episodes
    const sessBHistory = store.v3.queryHistoricalContext('我以前在新宿住过哪里吃过什么？', {
      sessionId: sessB,
      workspaceId: ws1,
      lens: 'full',
    })
    expect(sessBHistory.some(ep => ep.summary.includes('京王广场'))).toBe(false)
    expect(sessBHistory.some(ep => ep.summary.includes('新宿站南口'))).toBe(false)
    expect(sessBHistory.some(ep => ep.memoryIds.includes(sessionOnlyRec.id))).toBe(false)

    // sessB in same workspace ws1 DOES still see ws1's workspace-scoped episode
    const sessBWsHistory = store.v3.queryHistoricalContext('我以前打包工具用过什么？', {
      sessionId: sessB,
      workspaceId: ws1,
      lens: 'full',
    })
    expect(sessBWsHistory.some(ep => ep.memoryIds.includes(wsRec.id))).toBe(true)

    // sessA DOES see its own session-scoped episodes
    const sessAHistory = store.v3.queryHistoricalContext('我以前在新宿住过哪里？', {
      sessionId: sessA,
      workspaceId: ws1,
      lens: 'full',
    })
    expect(sessAHistory.some(ep => ep.memoryIds.includes(sessionOnlyRec.id))).toBe(true)

    // 2. Workspace-only lens: excludes global episodes (workspaceId === '' && sessionId === '')
    const wsLensHistory = store.v3.queryHistoricalContext('我以前喝什么咖啡？', {
      sessionId: sessA,
      workspaceId: ws1,
      lens: 'workspace',
    })
    expect(wsLensHistory.some(ep => ep.memoryIds.includes(globalRec.id))).toBe(false)
    expect(wsLensHistory.some(ep => ep.summary.includes('耶加雪菲'))).toBe(false)

    // Full lens from another workspace ws2 still sees global episode, NOT ws1 episode
    const ws2FullHistory = store.v3.queryHistoricalContext('我以前喝什么咖啡？', {
      sessionId: sessB,
      workspaceId: ws2,
      lens: 'full',
    })
    expect(ws2FullHistory.some(ep => ep.memoryIds.includes(globalRec.id))).toBe(true)
    expect(ws2FullHistory.some(ep => ep.memoryIds.includes(wsRec.id))).toBe(false)

    // 3. Incognito lens: returns empty unconditionally
    const incognitoHistory = store.v3.queryHistoricalContext('我以前打包工具用过什么？', {
      sessionId: sessA,
      workspaceId: ws1,
      lens: 'incognito',
    })
    expect(incognitoHistory).toEqual([])

    // 4. mutedIds: excludes muted memory IDs
    const mutedHistory = store.v3.queryHistoricalContext('以前团队周五做什么复盘？', {
      sessionId: sessA,
      workspaceId: ws1,
      lens: 'full',
      mutedIds: new Set([mutedWsRec.id]),
    })
    expect(mutedHistory.some(ep => ep.memoryIds.includes(mutedWsRec.id))).toBe(false)
    expect(mutedHistory.some(ep => ep.summary.includes('慢查询复盘'))).toBe(false)

    // 5. buildPreStepEnrichment forwards sessionId even when params.view is omitted
    const enrichmentOtherSession = await store.v3.buildPreStepEnrichment({
      userText: '我以前在新宿住过哪里？',
      hits: [],
      sessionId: String(sessB),
      workspaceId: String(ws1),
      readOnly: true,
    })
    expect(enrichmentOtherSession.historicalEpisodes.some(ep => ep.summary.includes('京王广场'))).toBe(false)
    expect(enrichmentOtherSession.block).not.toContain('京王广场')
  })

  it('[P1-4] executes forget purge/tombstone inside persistence lock and reconciles orphaned episodic records on reload', async () => {
    const dir = await makeTempDir('avenlo-p1-4-')
    let episodicStillPresentDuringCallback: boolean | undefined
    let tombstonePresentDuringCallback: boolean | undefined
    const holder: { store?: MemoryStore } = {}

    const store1 = await MemoryStore.open(dir, {}, undefined, (detail) => {
      if (detail.kind === 'forget' && holder.store !== undefined) {
        episodicStillPresentDuringCallback = holder.store.v3.episodic.queryEpisodes({ query: '陆家嘴' }).length > 0
        tombstonePresentDuringCallback = holder.store.isTombstonedText('以前我在上海陆家嘴写量化交易策略', { kind: 'global' })
      }
    })
    holder.store = store1
    cleanups.push(() => { store1.close() })

    const view: MemoryView = { sessionId: SessionId('sess-p1-4') }
    const normalForgetRec = (await store1.remember({
      category: 'user_fact',
      text: '以前我在上海陆家嘴写量化交易策略',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [1], detail: 'normal', nature: 'reported' },
    }, view)).record!
    const crashVictimRec = (await store1.remember({
      category: 'user_fact',
      text: '以前我在深圳南山做过无人机飞控系统',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [2], detail: 'crash-victim', nature: 'reported' },
    }, view)).record!
    const survivorRec = (await store1.remember({
      category: 'user_fact',
      text: '以前我在杭州滨江写过编译器后端',
      scope: { kind: 'global' },
      source: { sessionId: view.sessionId, seqs: [3], detail: 'survivor', nature: 'reported' },
    }, view)).record!

    // Normal forget: episodic purge & tombstone commit MUST have completed BEFORE onMemoryChanged fires (inside lock)
    await store1.forget(normalForgetRec.id, undefined, undefined, view)
    expect(episodicStillPresentDuringCallback).toBe(false)
    expect(tombstonePresentDuringCallback).toBe(true)

    // Verify crashVictimRec currently exists in episodic.sqlite and is NOT yet tombstoned
    expect(store1.v3.episodic.queryEpisodes({ query: '无人机飞控' })).toHaveLength(1)
    expect(store1.isTombstonedText(crashVictimRec.text, crashVictimRec.scope)).toBe(false)
    store1.close()

    // Simulate crash right after memories table committed status='deleted' BEFORE episodic purge or tombstone write
    const existingVictim = readCoreMemoryDoc(dir).memories.records.find(r => r.id === crashVictimRec.id)
    expect(existingVictim).toBeDefined()
    const crashDb = openCoreDb(dir)
    crashDb.withImmediateTx((_db, prepare) => {
      upsertMemoryRecordInTx(prepare, { ...existingVictim!, status: 'deleted' })
      bumpMemoryDocRevInTx(prepare)
    })
    crashDb.close()

    // Reopen -> startup reconciliation must purge the orphaned episodic event AND record the missing tombstone
    const store2 = await MemoryStore.open(dir)
    cleanups.push(() => { store2.close() })
    expect(store2.v3.episodic.queryEpisodes({ query: '无人机飞控' })).toEqual([])
    const recalledAfterReconcile = store2.v3.queryHistoricalContext('我以前在深圳南山做过什么飞控？', view)
    expect(recalledAfterReconcile.some(ep =>
      ep.memoryIds.includes(crashVictimRec.id) || ep.summary.includes('无人机飞控'),
    )).toBe(false)
    expect(store2.isTombstonedText(crashVictimRec.text, crashVictimRec.scope)).toBe(true)

    // Survivor remains completely intact
    expect(store2.v3.episodic.queryEpisodes({ query: '编译器后端' })).toHaveLength(1)
    expect(store2.get(survivorRec.id, view)?.id).toBe(survivorRec.id)

    // Idempotent second reload must NOT bump tombstones_rev when already reconciled
    expect(existsSync(join(dir, 'tombstones.json'))).toBe(false)
    const beforeTombCount = store2.v3.tombstones.list().length
    const revBefore = openCoreDb(dir).withRead((_db, prepare) => (
      prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get() as { value?: string } | undefined
    )?.value, '')
    store2.close()

    const store3 = await MemoryStore.open(dir)
    cleanups.push(() => { store3.close() })
    const revAfter = openCoreDb(dir).withRead((_db, prepare) => (
      prepare("SELECT value FROM memory_meta WHERE key = 'tombstones_rev'").get() as { value?: string } | undefined
    )?.value, '')
    expect(store3.v3.tombstones.list()).toHaveLength(beforeTombCount)
    expect(revAfter).toBe(revBefore)
  })

  it('[P1-5] checks contradictions over only gateHits without running full-store inspectHealth(view) on pre-step', async () => {
    const home = await makeTempDir('avenlo-p1-5-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new RecordingAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootSessionId = SessionId('sess-p1-5-conflict')
    const agent = await loop.create(rootSessionId, { provider: 'mock', model: 'mock' })

    // Seed two conflicting active memories directly into the store (coexisting polarity conflict) plus unrelated noise
    const memDir = join(home, 'avenlo')
    const seedStore = await MemoryStore.open(memDir)
    cleanups.push(() => { seedStore.close() })
    const view: MemoryView = { sessionId: rootSessionId }
    const pos = await seedStore.remember({
      category: 'user_fact',
      text: '前端工程代码规范里偏好使用 TypeScript 严格模式检查',
      scope: { kind: 'global' },
      source: { sessionId: rootSessionId, seqs: [1], detail: 'pos', nature: 'reported' },
    }, view)
    const neg = await seedStore.remember({
      category: 'user_fact',
      text: '前端工程代码规范里避免使用 TypeScript 严格模式检查',
      scope: { kind: 'global' },
      source: { sessionId: rootSessionId, seqs: [2], detail: 'neg', nature: 'reported' },
    }, view, undefined, { allowCoexistIds: [pos.record!.id], confirmed: true, approval: 'coexist-test' })
    expect(pos.record).toBeDefined()
    expect(neg.record).toBeDefined()
    for (let i = 0; i < 8; i += 1) {
      await seedStore.remember({
        category: 'user_fact',
        text: `无关背景档案编号 ${String(i)}：平时周末打羽毛球并记录跑步配速`,
        scope: { kind: 'global' },
        source: { sessionId: rootSessionId, seqs: [10 + i], detail: 'noise', nature: 'reported' },
      }, view)
    }
    // Verify health engine recognizes this pair as a contradiction and matches scoped detection identically
    const fullHealthContradictions = seedStore.inspectHealth(view).contradictions
    const scopedContradictions = detectScopedHitContradictions([pos.record!, neg.record!])
    expect(scopedContradictions).toEqual(fullHealthContradictions.filter(pair =>
      (pair.olderId === pos.record!.id && pair.newerId === neg.record!.id)
      || (pair.olderId === neg.record!.id && pair.newerId === pos.record!.id),
    ))
    expect(scopedContradictions).toHaveLength(1)
    seedStore.close()

    // Now spy on MemoryStore.prototype.inspectHealth and run a real pre-step turn matching both conflicting memories
    const healthSpy = vi.spyOn(MemoryStore.prototype, 'inspectHealth')
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '帮我看一下前端工程代码规范里 TypeScript 严格模式检查怎么定？' }],
      source: { kind: 'user', rpcId: 'p1-5-turn' },
    }))
    await agent.whenIdle()

    // Full-store inspectHealth MUST NOT be called on pre-step!
    expect(healthSpy).not.toHaveBeenCalled()

    // Conflicting hits MUST still surface <memory_conflict_clarify> identically!
    const lastReqText = JSON.stringify(adapter.requests.at(-1)?.messages ?? [])
    expect(lastReqText).toContain('<memory_conflict_clarify>')
    expect(lastReqText).toContain('偏好使用 TypeScript 严格模式检查')
    expect(lastReqText).toContain('避免使用 TypeScript 严格模式检查')
  })
})
