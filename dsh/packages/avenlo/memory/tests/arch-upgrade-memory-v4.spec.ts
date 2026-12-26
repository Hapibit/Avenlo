/**
 * L4 regression tests for deep Memory 4.0 upgrades (P0-1, P0-2, P0-3, P1-4, P1-5)
 * and Memory tool schemas, descriptions, and actionable error guidance (Part B).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import * as memoryPlugin from '../src/index.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { prepareBM25Tokens } from '../src/bm25.ts'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { memoryId } from '../src/durable.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { MemoryRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import { MemoryRecallEngine } from '../src/store-recall.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import type { MemoryPreference, MemoryRecord, MemoryView, RecentNote } from '../src/types.ts'
import { createChatRootAgent } from './memory-test-helpers.ts'

class ReplyAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly replies: string[]

  constructor(replies: readonly string[] = ['好的，收到。']) {
    super()
    this.replies = [...replies]
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    const text = this.replies.length > 1 ? (this.replies.shift() ?? 'ok') : (this.replies[0] ?? 'ok')
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function extractAvenloMemoryTexts(req: GenerateOptions): string[] {
  const out: string[] = []
  for (const msg of req.messages) {
    if (msg.role !== 'user' || msg.source?.kind !== 'avenlo-memory') continue
    const text = msg.content
      .filter((b): b is { readonly type: 'text'; readonly text: string } => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    if (text.length > 0) out.push(text)
  }
  return out
}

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
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Memory 4.0 deep architecture & tool upgrades', () => {
  it('[P0-1] ignores unrelated PRAGMA data_version bumps from companion_kv/pet_leases without 6-table reload or wiping graphCache', async () => {
    const dir = await makeTempDir('avenlo-p01-dv-')
    const storeA = await MemoryStore.open(dir)
    const storeB = await MemoryStore.open(dir)
    cleanups.push(() => { storeA.close(); storeB.close() })
    const sid = SessionId('sess-p01')
    const view: MemoryView = { sessionId: sid }

    const first = await storeA.remember({
      category: 'user_fact',
      text: '数据库事务一律使用 PostgreSQL 严格隔离级别与连接池超时上限',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'p01', nature: 'reported' },
    }, view)
    expect(first.record).toBeDefined()
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)

    // Warm runtimeDb.graphCache on storeA via bipartite PPR
    storeA.getRuntimeDb().expandWithBipartitePPR(new Map([[first.record!.id, 1]]), new Set([first.record!.id]))
    const dvBefore = storeA.getCoreDb().getSqliteDataVersion()

    // Separate SQLite connection simulates Companion/Pet writes bumping PRAGMA data_version
    const dbPath = resolveCoreDbPath(dir)
    const ext = new DatabaseSync(dbPath)
    try {
      ext.exec(`
        INSERT OR REPLACE INTO companion_kv (key, value_json, updated_at) VALUES ('pet:mood', '{"energy":88}', 1700000001);
        INSERT OR REPLACE INTO pet_leases (lease_key, token, expires_at, payload_json) VALUES ('lease:desktop', 'tok-1', 1900000000, '{"owner":"pet-worker"}');
      `)
    } finally {
      ext.close()
    }
    const dvAfter = storeA.getCoreDb().getSqliteDataVersion()
    expect(dvAfter).not.toBe(dvBefore)

    const invalidateGraphSpy = vi.spyOn(storeA.getRuntimeDb(), 'invalidateGraphCache')
    const coreDb = storeA.getCoreDb()
    const origWithRead = coreDb.withRead.bind(coreDb)
    const origWithImmediateTx = coreDb.withImmediateTx.bind(coreDb)
    const observedReadSql: string[] = []
    const observedTxSql: string[] = []
    vi.spyOn(coreDb, 'withRead').mockImplementation((fn, fallback) => origWithRead((db, prepare) => fn(db, (sql) => {
      observedReadSql.push(sql)
      return prepare(sql)
    }), fallback))
    vi.spyOn(coreDb, 'withImmediateTx').mockImplementation(fn => origWithImmediateTx((db, prepare) => fn(db, (sql) => {
      observedTxSql.push(sql)
      return prepare(sql)
    })))

    // 1. Read-only & async sync probes see memory_meta unchanged -> refresh sqliteDataVersion & return false with ZERO 6-table reload
    expect(await storeA.syncIfStaleOnDisk({ readOnly: true })).toBe(false)
    expect(storeA.syncIfStaleOnDiskSyncReadOnly()).toBe(false)
    expect(invalidateGraphSpy).not.toHaveBeenCalled()
    expect(observedReadSql.some(sql => sql.includes('FROM memories ORDER BY rowid ASC'))).toBe(false)

    // 2. Subsequent probe hits O(1) data_version fast-skip without even querying memory_meta!
    observedReadSql.length = 0
    expect(await storeA.syncIfStaleOnDisk({ readOnly: true })).toBe(false)
    expect(observedReadSql.some(sql => sql.includes('PRAGMA data_version'))).toBe(true)
    expect(observedReadSql.some(sql => sql.includes('FROM memory_meta'))).toBe(false)

    // 3. Write tx (loadCurrentStateInTx) also avoids 6-table reload when only unrelated tables bumped data_version
    const ext2 = new DatabaseSync(dbPath)
    try {
      ext2.exec('INSERT OR REPLACE INTO companion_kv (key, value_json, updated_at) VALUES (\'pet:mood\', \'{"energy":95}\', 1700000002);')
    } finally {
      ext2.close()
    }
    observedTxSql.length = 0
    await storeA.setCautious(true)
    expect(observedTxSql.some(sql => sql.includes('FROM memories ORDER BY rowid ASC'))).toBe(false)
    expect(invalidateGraphSpy).not.toHaveBeenCalled()

    // 4. Same-process second store instance STILL syncs storeA's real Memory mutation
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)
    expect(storeB.cautious()).toBe(true)

    // 5. Real external write to memories + doc_rev bump DOES reload storeA cleanly
    const ext3 = new DatabaseSync(dbPath)
    try {
      const extRow: MemoryRecord = {
        id: memoryId('ext-p01-rec'),
        factId: memoryId('fact-ext-p01'),
        category: 'user_fact',
        text: '外部进程写入的新增长期记忆条目',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [99], detail: 'external', nature: 'reported' },
        status: 'active',
        approvedBy: 'owner',
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        useCount: 0,
      }
      ext3.prepare(`
        INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
        VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, NULL, NULL, NULL, ?, ?)
      `).run(extRow.id, extRow.text, extRow.createdAt, JSON.stringify(extRow))
      const curRevRow = ext3.prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value?: string } | undefined
      const nextRev = (Number(curRevRow?.value ?? '0') || 0) + 1
      ext3.prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(nextRev))
    } finally {
      ext3.close()
    }
    expect(await storeA.syncIfStaleOnDisk({ readOnly: true })).toBe(true)
    expect(storeA.get(memoryId('ext-p01-rec'))?.text).toContain('外部进程写入')
  })

  it('[P0-2] promotes short_term -> long_term during turn/end positive feedback once reuse threshold is met, while keeping passive pre-step non-promoting', async () => {
    const home = await makeTempDir('avenlo-p02-promote-')
    vi.stubEnv('DSH_HOME', home)
    const memDir = join(home, 'avenlo')
    const seedStore = await MemoryStore.open(memDir)
    const seedSid = SessionId('sess-p02-seed')
    // Fill 4KB <core_memory> budget so our short_term record is recalled via pre-step <recalled_memory>
    for (let i = 1; i <= 16; i += 1) {
      await seedStore.remember({
        category: 'user_fact',
        kind: 'feedback',
        text: `核心全局原则 ${String(i)}：${'所有数据库迁移与核心模块变更必须附带可验证契约与回滚脚本，长期固化占满核心前缀窗口容量。'.repeat(2)}`,
        tier: 'long_term',
        trustTier: 'T0_OWNER',
        reusableKind: 'constraint',
        scope: { kind: 'global' },
        source: { sessionId: seedSid, seqs: [i], detail: 'core', nature: 'reported' },
      }, { sessionId: seedSid })
    }
    const shortRec = (await seedStore.remember({
      category: 'user_fact',
      text: '联调压测专用网关端口是 8742，排查超时优先检查 8742 网关日志',
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: seedSid, seqs: [20], detail: 'seed-short', nature: 'reported' },
    }, { sessionId: seedSid })).record!
    expect(shortRec.tier).toBe('short_term')
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter([
      // Turn 1: substantive adoption (useCount = 1 < threshold 2 -> stays short_term)
      '好的，排查超时我们会先检查 8742 网关端口日志并核对压测连接状态。',
      // Turn 2: unrelated long reply (hit_unadopted, even though pre-step bumped useCount to 2 -> MUST stay short_term!)
      '今天下午我们可以先讨论一下前端样式组件库的颜色主题与排版间距方案，不涉及后端服务。',
      // Turn 3: substantive adoption (useCount >= 2 + hit_helpful -> promotes to long_term!)
      '明白，现在立刻查看 8742 网关日志来定位联调压测期间出现的超时根因。',
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)

    // Turn 1 (session A)
    const agentA = await loop.create(SessionId('sess-p02-a'), { provider: 'mock', model: 'mock' })
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '联调压测网关 8742 超时怎么排查？' }],
      source: { kind: 'user', rpcId: 'p02-t1' },
    }))
    await agentA.whenIdle()
    expect(extractAvenloMemoryTexts(adapter.requests.at(-1)!).join('\n')).toContain('8742')

    await new Promise(resolve => setTimeout(resolve, 40))
    const check1 = await MemoryStore.open(memDir)
    expect(check1.get(shortRec.id)?.useCount).toBe(1)
    expect(check1.get(shortRec.id)?.tier).toBe('short_term')
    check1.close()

    // Turn 2 (session B, unadopted -> stays short_term despite useCount = 2)
    const agentB = await loop.create(SessionId('sess-p02-b'), { provider: 'mock', model: 'mock' })
    agentB.followup(createUserMessage({
      content: [{ type: 'text', text: '检查一下联调压测网关端口 8742 的日志路径' }],
      source: { kind: 'user', rpcId: 'p02-t2' },
    }))
    await agentB.whenIdle()
    expect(extractAvenloMemoryTexts(adapter.requests.at(-1)!).join('\n')).toContain('8742')

    await new Promise(resolve => setTimeout(resolve, 40))
    const check2 = await MemoryStore.open(memDir)
    expect(check2.get(shortRec.id)?.useCount).toBeGreaterThanOrEqual(2)
    expect(check2.get(shortRec.id)?.tier).toBe('short_term')
    check2.close()

    // Turn 3 (session C, substantive adoption -> hit_helpful promotes to long_term!)
    const agentC = await loop.create(SessionId('sess-p02-c'), { provider: 'mock', model: 'mock' })
    agentC.followup(createUserMessage({
      content: [{ type: 'text', text: '再次排查联调压测 8742 网关端口超时日志' }],
      source: { kind: 'user', rpcId: 'p02-t3' },
    }))
    await agentC.whenIdle()
    expect(extractAvenloMemoryTexts(adapter.requests.at(-1)!).join('\n')).toContain('8742')

    await new Promise(resolve => setTimeout(resolve, 60))
    const check3 = await MemoryStore.open(memDir)
    cleanups.push(() => { check3.close() })
    const promoted = check3.get(shortRec.id)
    expect(promoted?.tier).toBe('long_term')
    expect(promoted?.reuseCount).toBeGreaterThanOrEqual(2)
    expect(promoted?.sourceIds).toEqual(expect.arrayContaining([shortRec.id]))
  })

  it('[P0-3] threads effectiveEbbinghausScore + FadeMem into async hybrid recall, prevents <memory_evidence_gap> + <recalled_memory> contradiction, and avoids redundant store.search', async () => {
    // Part 3a: Async hybrid scoring reflects usageTracker derived retrieval_count + FadeMem tie-break bonus
    const dir = await makeTempDir('avenlo-p03-async-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(() => { runtimeDb.close() })
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const nowMs = Date.parse('2026-12-01T00:00:00.000Z')
    const sid = SessionId('sess-p03-async')
    const weakRow: MemoryRecord = {
      id: memoryId('async-weak'),
      factId: memoryId('f-weak'),
      category: 'user_fact',
      text: '部署前端静态资源前需要检查 CDN 缓存刷新',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-async-weak', detail: 'seed', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      trustTier: 'T2_CONSOLIDATED',
      createdAt: '2026-09-01T00:00:00.000Z',
      lastUsedAt: '2026-09-01T00:00:00.000Z',
      useCount: 0,
    }
    const strongRow: MemoryRecord = {
      id: memoryId('async-strong'),
      factId: memoryId('f-strong'),
      category: 'user_fact',
      text: '上线发布静态构建产物必须附带版本校验清单',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-async-strong', detail: 'seed', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      trustTier: 'T0_OWNER',
      createdAt: '2026-09-01T00:00:00.000Z',
      lastUsedAt: '2026-09-01T00:00:00.000Z',
      useCount: 0,
    }
    // Give strongRow heavy derived usage ONLY inside usageTracker (record.useCount remains 0 on object!)
    for (let i = 0; i < 6; i += 1) {
      usageTracker.recordDerivedUsage(runtimeDb, [strongRow], '2026-11-30T23:00:00.000Z')
    }
    const asyncRes = await engine.renderRecalledContextAsyncDetailed({
      sessionId: sid,
      visible: new Set(),
      query: '发布静态构建缓存检查',
      view: { sessionId: sid },
      maxBytesCap: 2048,
      limit: 2,
      coreIds: new Set(),
      embeddingMode: 'local',
      preferences: [],
      usageTracker,
      recallReadOnly: async () => ({
        mode: 'hybrid',
        records: [weakRow, strongRow],
        embedded: 2,
        missing: 0,
        complete: true,
      }),
      renderLexicalFallback: () => ({ text: '', ids: [] }),
    })
    // Even though weakRow was rank 0 in raw recall, strongRow's derived Ebbinghaus + FadeMem T0_OWNER boost promotes it to #1!
    expect(asyncRes.ids[0]).toBe(strongRow.id)
    expect(asyncRes.ids).toContain(weakRow.id)

    // Part 3b & 3c: Live pre-step reconciles LOW_EVIDENCE_ABSTAIN (never emits <memory_evidence_gap> + <recalled_memory> together)
    // and never runs redundant sync store.search after recallExecuted
    const home = await makeTempDir('avenlo-p03-live-')
    vi.stubEnv('DSH_HOME', home)
    const memDir = join(home, 'avenlo')
    const seedStore = await MemoryStore.open(memDir)
    const weakRec = (await seedStore.remember({
      category: 'user_fact',
      text: '平时偶尔会在阳台上养几盆多肉植物',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'seed', nature: 'reported' },
    }, { sessionId: sid })).record!
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter(['目前没有记录你居住的城市。'])
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-p03-live'), { provider: 'mock', model: 'mock' })

    const usageSpy = vi.spyOn(MemoryStore.prototype, 'recordMatchedUsage')
    const searchSpy = vi.spyOn(MemoryStore.prototype, 'search')
    const subThresholdSpy = vi.spyOn(MemoryStore.prototype, 'renderRecalledContextAsyncDetailed')
      .mockResolvedValueOnce({
        text: `<recalled_memory>\n${JSON.stringify([{ category: 'user_fact', scope: 'global', text: weakRec.text }])}\n</recalled_memory>`,
        ids: [weakRec.id],
        topScore: 0.02, // Below 0.05 minHitScore -> triggers LOW_EVIDENCE_ABSTAIN
      })
      .mockResolvedValueOnce({
        text: '',
        ids: [],
      })

    // Turn 1: Sub-threshold hit on personal fact question -> <memory_evidence_gap> emitted, <recalled_memory> DROPPED, no usage tracking!
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你还记得我住在哪个城市吗？' }],
      source: { kind: 'user', rpcId: 'p03-gap' },
    }))
    await agent.whenIdle()
    const turn1Injected = extractAvenloMemoryTexts(adapter.requests[0]!).join('\n')
    expect(turn1Injected).toContain('<memory_evidence_gap>')
    expect(turn1Injected).not.toContain('<recalled_memory>')
    expect(usageSpy).not.toHaveBeenCalled()

    // Turn 2: Zero recalled hits with delivered core_memory -> MUST NOT fall back to redundant sync store.search!
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你还记得我养过什么宠物吗？' }],
      source: { kind: 'user', rpcId: 'p03-nosearch' },
    }))
    await agent.whenIdle()
    expect(subThresholdSpy).toHaveBeenCalledTimes(2)
    expect(searchSpy).not.toHaveBeenCalled()
    expect(nowMs).toBeGreaterThan(0)
  })

  it('[P1-4] unblocks associative spreadActivation under weak BM25 hits and full weak lexical matches for dining/safety constraint hubs', async () => {
    const dir = await makeTempDir('avenlo-p14-assoc-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sid = SessionId('sess-p14')
    const view: MemoryView = { sessionId: sid }

    const hobby = (await store.remember({
      category: 'user_fact',
      text: '周末喜欢和朋友在家联机打游戏放松',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'hobby', nature: 'reported' },
    }, view)).record!
    const allergy = (await store.remember({
      category: 'user_fact',
      text: '对花生严重过敏，绝不能吃含花生的菜品',
      reusableKind: 'constraint',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'allergy', nature: 'reported' },
    }, view)).record!

    // 1. Weak BM25 hit ("周末" -> hobby) MUST still surface allergy constraint via hub:dining_diet in BOTH search and pre-step!
    const searchHits = store.search('周末请客点菜', undefined, 5, view)
    expect(searchHits.map(r => r.id)).toContain(hobby.id)
    expect(searchHits.map(r => r.id)).toContain(allergy.id)
    expect(searchHits.findIndex(r => r.id === hobby.id)).toBeLessThan(searchHits.findIndex(r => r.id === allergy.id))

    const recalledXml = store.renderRelevantContext(sid, new Set(), '周末请客点菜', view, new Set(), 2048, 3)
    expect(recalledXml).toContain('打游戏')
    expect(recalledXml).toContain('花生严重过敏')

    // 2. Even when weak "周末" lexical hits reach limit (5), priority constraint hub STILL rescues allergy!
    for (let i = 1; i <= 4; i += 1) {
      await store.remember({
        category: 'user_fact',
        text: `周末习惯记录 ${String(i)}：通常在周六上午整理书桌与相册`,
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [10 + i], detail: 'weekend', nature: 'reported' },
      }, view)
    }
    const fullLimitSearch = store.search('周末请客点菜', undefined, 5, view)
    expect(fullLimitSearch.map(r => r.id)).toContain(allergy.id)
  })

  it('[P1-5] preserves c++/c#/f# left boundaries, upgrades weak primary hits via bilingual Math.max, and applies exact-ident + Q-value rerank in lexical pre-step', async () => {
    // 5a: Left boundary on c++, c#, f# in bm25.ts
    const syncTokens = prepareBM25Tokens('sync++ counter').map(t => t.term)
    expect(syncTokens).toContain('sync')
    expect(syncTokens).not.toContain('cpp')
    expect(syncTokens).not.toContain('cplusplus')
    expect(syncTokens).not.toContain('syn')

    const hashTokens = prepareBM25Tokens('pdf#page=2 topic#1').map(t => t.term)
    expect(hashTokens).not.toContain('fsharp')
    expect(hashTokens).not.toContain('csharp')

    const validLangTokens = prepareBM25Tokens('使用C++与C#以及F#开发底层库').map(t => t.term)
    expect(validLangTokens).toContain('cpp')
    expect(validLangTokens).toContain('cplusplus')
    expect(validLangTokens).toContain('csharp')
    expect(validLangTokens).toContain('fsharp')

    // 5b & 5c: Bilingual Math.max upgrade, exact-ident rerank, and procedural Q-value rerank in renderRelevantContextDetailed
    const dir = await makeTempDir('avenlo-p15-lex-')
    const runtimeDb = new MemoryRuntimeDb(dir)
    cleanups.push(() => { runtimeDb.close() })
    const engine = new MemoryRecallEngine()
    const usageTracker = new MemoryUsageTracker()
    const sid = SessionId('sess-p15')
    const view: MemoryView = { sessionId: sid }
    const nowIso = '2026-12-01T00:00:00.000Z'
    const nowMs = Date.parse(nowIso)

    // Bilingual alias upgrade: weak primary hit on "项目" boosted via bilingual expansion (postgresql/connection/pool/timeout)
    const recWeakZh: MemoryRecord = {
      id: memoryId('p15-weak-zh'),
      factId: memoryId('f-p15-1'),
      category: 'user_fact',
      text: '项目常规巡检清单包含每周五检查日志归档',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-p15-1', detail: 's', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    const recBilingual: MemoryRecord = {
      id: memoryId('p15-bilingual'),
      factId: memoryId('f-p15-2'),
      category: 'user_fact',
      text: '项目 PostgreSQL connection pool timeout 固定为 5000ms',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-p15-2', detail: 's', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    // Exact identifier rerank
    const recGenericErr: MemoryRecord = {
      id: memoryId('p15-err-generic'),
      factId: memoryId('f-p15-3'),
      category: 'user_fact',
      text: '登录鉴权报错时先核对会话签名与网关转发头是否完整',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-p15-3', detail: 's', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    const recExactErr: MemoryRecord = {
      id: memoryId('p15-err-exact'),
      factId: memoryId('f-p15-4'),
      category: 'user_fact',
      text: '登录报错 ERR_AUTH_401 通常是会话签名过期所致',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-p15-4', detail: 's', nature: 'reported' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    // Procedural Q-value rerank
    const recFlakyProc: MemoryRecord = {
      id: memoryId('p15-proc-low'),
      factId: memoryId('f-p15-5'),
      category: 'shared_experience',
      kind: 'pitfall',
      text: '构建缓存损坏排查步骤：尝试重启本地守护进程并清理构建产物',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [5], detail: 's', nature: 'observed' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    const recVerifiedProc: MemoryRecord = {
      id: memoryId('p15-proc-high'),
      factId: memoryId('f-p15-6'),
      category: 'shared_experience',
      kind: 'pitfall',
      text: '构建缓存损坏排查步骤：运行 pnpm store prune 并删除 .vite 缓存目录',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [6], detail: 's', nature: 'observed' },
      status: 'active',
      approvedBy: 'owner',
      createdAt: nowIso,
      lastUsedAt: nowIso,
      useCount: 0,
    }
    for (let i = 0; i < 4; i += 1) {
      usageTracker.recordRetrievalFeedback(runtimeDb, { kind: 'causal_regression', recordIds: [recFlakyProc.id] })
      usageTracker.recordRetrievalFeedback(runtimeDb, { kind: 'causal_verified_pass', recordIds: [recVerifiedProc.id] })
    }

    const doc = {
      format: 2 as const,
      cautious: false,
      drafts: [],
      records: [recWeakZh, recBilingual, recGenericErr, recExactErr, recFlakyProc, recVerifiedProc],
      approvals: [],
      evolutions: [],
    }
    const prefsDoc = emptyPreferences()

    const bilingualRes = engine.renderRelevantContextDetailed({
      memories: doc, preferencesDoc: prefsDoc, contentGeneration: 1, prefsGeneration: 1, maxBytesCap: 2048,
      sessionId: sid, visible: new Set(), query: '项目数据库连接池超时', resolvedView: view,
      excludeIds: new Set(), limit: 2, usageTracker, runtimeDb, nowMs,
    })
    expect(bilingualRes.ids[0]).toBe(recBilingual.id)

    const exactRes = engine.renderRelevantContextDetailed({
      memories: doc, preferencesDoc: prefsDoc, contentGeneration: 1, prefsGeneration: 1, maxBytesCap: 2048,
      sessionId: sid, visible: new Set(), query: '登录报错 ERR_AUTH_401', resolvedView: view,
      excludeIds: new Set(), limit: 2, usageTracker, runtimeDb, nowMs,
    })
    expect(exactRes.ids[0]).toBe(recExactErr.id)

    const procRes = engine.renderRelevantContextDetailed({
      memories: doc, preferencesDoc: prefsDoc, contentGeneration: 1, prefsGeneration: 1, maxBytesCap: 2048,
      sessionId: sid, visible: new Set(), query: '构建缓存损坏排查步骤', resolvedView: view,
      excludeIds: new Set(), limit: 2, usageTracker, runtimeDb, nowMs,
    })
    expect(procRes.ids[0]).toBe(recVerifiedProc.id)
  })

  it('[Part B] exposes crisp tool schemas/descriptions and actionable errors across remember, correct, search, forget, and experience', async () => {
    const home = await makeTempDir('avenlo-partb-tools-')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    ctx.llm.registerAdapter(['mock'], new ReplyAdapter(['ok']))
    await mountAgentLoopTestHarness(ctx)
    const agent = await createChatRootAgent(ctx, SessionId('sess-partb'), { provider: 'mock', model: 'mock' })

    // Append a real user message so forget/experience can be invoked directly
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '请帮我核对一下记忆工具参数校验。' }],
      source: { kind: 'user', rpcId: 'partb-u1' },
    }))
    await agent.whenIdle()

    const getDef = (toolName: string): ToolDefinition => {
      const def = agent.ctx.tools.get(toolName, agent)
      expect(def, `tool ${toolName} should be registered`).toBeDefined()
      return def!
    }
    const readParam = (def: ToolDefinition, key: string): { description?: string; examples?: readonly unknown[] } => {
      const schema = def.parameters as {
        readonly properties?: Record<string, { readonly description?: string; readonly examples?: readonly unknown[] }>
      } & Record<string, { readonly description?: string; readonly examples?: readonly unknown[] }>
      return schema.properties?.[key] ?? schema[key] ?? {}
    }

    for (const writeToolName of ['avenlo_memory_remember', 'avenlo_memory_correct'] as const) {
      const def = getDef(writeToolName)
      expect(readParam(def, 'category').description).toContain('fictional')
      expect(readParam(def, 'nature').description).toContain('user_fact')
      expect(readParam(def, 'source_seq').description).toContain('通常省略，默认自动绑定本轮最新用户输入；仅在明确回指历史消息时填写')
      expect(readParam(def, 'expires_at').description).toContain('2026-12-31T23:59:59+08:00')
      expect(readParam(def, 'expires_at').examples).toContain('2026-12-31T23:59:59+08:00')
    }

    const searchDef = getDef('avenlo_memory_search')
    expect(searchDef.description).toContain('avenlo_kb_search')
    expect(searchDef.description).toContain('avenlo_companion_life')
    expect(readParam(searchDef, 'query').description?.length ?? 0).toBeGreaterThan(10)
    expect(readParam(searchDef, 'domain').description).toContain('daily')
    expect(readParam(searchDef, 'domain').description).toContain('project')
    expect(readParam(searchDef, 'category').description).toContain('user_fact')

    // Enriched actionable errors on avenlo_memory_forget
    const forgetDef = getDef('avenlo_memory_forget')
    const makeExec = (name: string, args: unknown = {}): ToolRunContext => {
      const callId = ToolCallId(`call-${name}`)
      return {
        name,
        callId,
        rootCallId: callId,
        token: Symbol(name) as ToolExecutionToken,
        arguments: args,
        agent,
        signal: new AbortController().signal,
        deferContext() {},
        concludeTurn() {},
      }
    }
    await expect(forgetDef.execute({ ids: [] }, makeExec('avenlo_memory_forget')))
      .rejects.toThrow(/1–20.*avenlo_memory_search/u)
    await expect(forgetDef.execute({ ids: ['non-existent-id'] }, makeExec('avenlo_memory_forget')))
      .rejects.toThrow(/non-existent-id.*avenlo_memory_search.*avenlo_memory_index/u)

    // Enriched actionable errors on avenlo_memory_experience
    const expDef = getDef('avenlo_memory_experience')
    await expect(expDef.execute({ action: 'remember', candidate_id: 'bad-format', category: 'ai_background' }, makeExec('avenlo_memory_experience')))
      .rejects.toThrow(/1:2:3.*ai_background.*shared_experience.*action: "list"/u)
    await expect(expDef.execute({ action: 'remember', candidate_id: '1:2:3', category: 'ai_background' }, makeExec('avenlo_memory_experience')))
      .rejects.toThrow(/1:2:3.*action: "list"/u)
  })

  it('[Post-Arch Fix 1] hydrates recent/preferences/commitSeq in applyCommittedDocs and never masks external doc_rev bumps via fastSkipped', async () => {
    const dir = await makeTempDir('avenlo-fix1-partial-wm-')
    const storeA = await MemoryStore.open(dir)
    cleanups.push(() => { storeA.close() })
    const sid = SessionId('sess-fix1')
    const view: MemoryView = { sessionId: sid }
    const dbPath = resolveCoreDbPath(dir)

    const baseRec = (await storeA.remember({
      category: 'user_fact',
      text: '主服务端口配置遵循环境变量优先原则',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'base', nature: 'reported' },
    }, view)).record!
    const bumpExtDocRev = (ext: DatabaseSync): number => {
      const row = ext.prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value?: string } | undefined
      const next = (Number(row?.value ?? '0') || 0) + 1
      ext.prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(next))
      return next
    }
    const insertExtNote = (
      ext: DatabaseSync,
      id: string,
      text: string,
      seq: number,
      memoryIds?: readonly ReturnType<typeof memoryId>[],
    ) => {
      const note: RecentNote = {
        id,
        text,
        source: { sessionId: sid, seqs: [seq], detail: 'ext', nature: 'reported' },
        at: '2026-12-01T00:00:00.000Z',
        shadowedSeqs: [],
        sharing: 'shared',
        ...(memoryIds ? { memoryIds: [...memoryIds] } : {}),
      }
      ext.prepare(`
        INSERT INTO memory_recent_notes (id, scope_kind, scope_id, shared, updated_at, payload_json)
        VALUES (?, 'global', NULL, 1, ?, ?)
      `).run(note.id, note.at, JSON.stringify(note))
    }
    const insertExtRecord = (ext: DatabaseSync, id: string, text: string) => {
      const row: MemoryRecord = {
        id: memoryId(id),
        factId: memoryId(`fact-${id}`),
        category: 'user_fact',
        text,
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [88], detail: 'ext', nature: 'reported' },
        status: 'active',
        approvedBy: 'owner',
        createdAt: '2026-12-01T00:00:00.000Z',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
        useCount: 0,
      }
      ext.prepare(`
        INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json)
        VALUES (?, 'active', 'user_fact', 'profile', 'global', NULL, ?, NULL, NULL, NULL, ?, ?)
      `).run(row.id, row.text, row.createdAt, JSON.stringify(row))
    }

    // 1a. External recent note written before setCautious / mutate / commitOwnerPreference MUST be hydrated into storeA.recentNotes()
    const ext1 = new DatabaseSync(dbPath)
    try {
      insertExtNote(ext1, 'ext-note-cautious', '跨进程近期要点：setCautious 不得丢失近期要点', 2)
      bumpExtDocRev(ext1)
    } finally {
      ext1.close()
    }
    await storeA.setCautious(true)
    expect(storeA.recentNotes(view).map(n => n.id)).toContain('ext-note-cautious')
    await storeA.setCautious(false)

    const ext2 = new DatabaseSync(dbPath)
    try {
      insertExtNote(ext2, 'ext-note-mutate', '跨进程近期要点：mutate 不得丢失近期要点', 3)
      bumpExtDocRev(ext2)
    } finally {
      ext2.close()
    }
    await storeA.remember({
      category: 'user_fact',
      text: '数据库连接失败时必须输出完整错误码便于定位',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [4], detail: 'mutate', nature: 'reported' },
    }, view)
    expect(storeA.recentNotes(view).map(n => n.id)).toContain('ext-note-mutate')

    const ext3 = new DatabaseSync(dbPath)
    try {
      insertExtNote(ext3, 'ext-note-pref', '跨进程近期要点：commitOwnerPreference 不得丢失近期要点', 5)
      bumpExtDocRev(ext3)
    } finally {
      ext3.close()
    }
    await storeA.setOwnerPreference(baseRec.id, { importance: 80 }, null, new AbortController().signal, view)
    expect(storeA.recentNotes(view).map(n => n.id)).toContain('ext-note-pref')

    // 1b. flushDirtyUsageStats when plan.flushed === 0 MUST NOT call refreshDbProbeVersion() and mask an external doc_rev write
    const tempRec = (await storeA.remember({
      category: 'user_fact',
      text: '待外部删除的临时脏用量测试记录',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [6], detail: 'temp', nature: 'reported' },
    }, view)).record!
    await storeA.recordMatchedUsage([tempRec.id], view)

    const ext4 = new DatabaseSync(dbPath)
    try {
      ext4.prepare('DELETE FROM memories WHERE id = ?').run(tempRec.id)
      insertExtRecord(ext4, 'ext-unmasked-flush0', '外部写入：plan.flushed === 0 绝不能通过 fastSkipped 永久掩盖')
      bumpExtDocRev(ext4)
    } finally {
      ext4.close()
    }
    expect(await storeA.flushDirtyUsageStats()).toBe(0)
    expect(await storeA.syncIfStaleOnDisk({ readOnly: true })).toBe(true)
    expect(storeA.get(memoryId('ext-unmasked-flush0'))?.text).toContain('绝不能通过 fastSkipped 永久掩盖')

    // 1c. flushDirtyUsageStats when plan.flushed > 0 hydrates memories + recent + preferences cleanly
    await storeA.recordMatchedUsage([baseRec.id], view)
    const ext5 = new DatabaseSync(dbPath)
    try {
      insertExtRecord(ext5, 'ext-hydrated-flush1', '外部写入：flushDirtyUsageStats 写回时一并同步新记忆')
      insertExtNote(ext5, 'ext-note-flush1', '跨进程近期要点：flushDirtyUsageStats 一并同步近期要点', 7)
      const extPref: MemoryPreference = {
        factId: baseRec.factId,
        pinned: true,
        importance: 95,
        updatedAt: '2026-12-01T00:05:00.000Z',
      }
      ext5.prepare(`
        INSERT INTO memory_preferences (fact_id, updated_at, payload_json) VALUES (?, ?, ?)
        ON CONFLICT(fact_id) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json
      `).run(extPref.factId, extPref.updatedAt, JSON.stringify(extPref))
      bumpExtDocRev(ext5)
    } finally {
      ext5.close()
    }
    expect(await storeA.flushDirtyUsageStats()).toBeGreaterThan(0)
    expect(storeA.get(memoryId('ext-hydrated-flush1'))?.text).toContain('一并同步新记忆')
    expect(storeA.recentNotes(view).map(n => n.id)).toContain('ext-note-flush1')
    expect(storeA.isPinned(baseRec.id)).toBe(true)

    // 1d. reconcileForgottenState when committed === undefined MUST NOT mask an external doc_rev write via fastSkipped
    const delRec = (await storeA.remember({
      category: 'user_fact',
      text: '将被遗忘用于测试 reconcileForgottenState 并发对账的记录',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [8], detail: 'del', nature: 'reported' },
    }, view)).record!
    await storeA.forget([delRec.id])

    const ext6 = new DatabaseSync(dbPath)
    try {
      insertExtNote(ext6, 'stale-forgotten-note', delRec.text, 8, [delRec.id])
      bumpExtDocRev(ext6)
    } finally {
      ext6.close()
    }
    const coreDbRace = openCoreDb(dbPath)
    const origWithRead = coreDbRace.withRead.bind(coreDbRace)
    let injectedConcurrentCleanup = false
    vi.spyOn(coreDbRace, 'withRead').mockImplementation((fn, fallback) => {
      const res = origWithRead(fn, fallback)
      const hasStaleNote = Array.isArray(res) && res.some(
        (item: unknown) => typeof item === 'object' && item !== null && Reflect.get(item, 'id') === 'stale-forgotten-note',
      )
      if (!injectedConcurrentCleanup && hasStaleNote) {
        injectedConcurrentCleanup = true
        const extRace = new DatabaseSync(dbPath)
        try {
          extRace.prepare('DELETE FROM memory_recent_notes WHERE id = ?').run('stale-forgotten-note')
          insertExtRecord(extRace, 'ext-unmasked-reconcile', '外部写入：reconcileForgottenState committed === undefined 绝不能掩盖')
          bumpExtDocRev(extRace)
        } finally {
          extRace.close()
        }
      }
      return res
    })
    const storeRace = await MemoryStore.open(dir, {}, undefined, undefined, undefined, undefined, undefined, { coreDb: coreDbRace })
    cleanups.push(() => { storeRace.close() })
    expect(injectedConcurrentCleanup).toBe(true)
    expect(await storeRace.syncIfStaleOnDisk({ readOnly: true })).toBe(true)
    expect(storeRace.get(memoryId('ext-unmasked-reconcile'))?.text).toContain('committed === undefined 绝不能掩盖')
  })

  it('[Post-Arch Fix 2] clears <recalled_memory> and skips usage promotion on FORGOTTEN_TOMBSTONE while keeping post-forget grounded hits GROUNDED_HIGH', async () => {
    const home = await makeTempDir('avenlo-fix2-tombstone-')
    vi.stubEnv('DSH_HOME', home)
    const memDir = join(home, 'avenlo')
    const sid = SessionId('sess-fix2')
    const seedStore = await MemoryStore.open(memDir)
    const forgottenDrink = (await seedStore.remember({
      category: 'user_fact',
      text: '我最喜欢的饮品是冰无糖乌龙茶',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'seed-forget', nature: 'reported' },
    }, { sessionId: sid })).record!
    await seedStore.forget([forgottenDrink.id])
    const unrelatedRec = (await seedStore.remember({
      category: 'user_fact',
      text: '书房窗台上养着两盆绿萝植物',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'unrelated', nature: 'reported' },
    }, { sessionId: sid })).record!
    seedStore.close()

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin)
    const adapter = new ReplyAdapter(['你之前让我忘掉了饮品记录，我没有保留。', '你现在最喜欢的饮品是热美式咖啡。'])
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-fix2-live'), { provider: 'mock', model: 'mock' })

    const usageSpy = vi.spyOn(MemoryStore.prototype, 'recordMatchedUsage')
    const recallSpy = vi.spyOn(MemoryStore.prototype, 'renderRecalledContextAsyncDetailed')
      .mockResolvedValueOnce({
        text: `<recalled_memory>\n${JSON.stringify([{ category: 'user_fact', scope: 'global', text: unrelatedRec.text }])}\n</recalled_memory>`,
        ids: [unrelatedRec.id],
        topScore: 0.65,
      })

    // Turn 1: Tombstone match with ungrounded hit -> emits <memory_forgotten_tombstone>, drops <recalled_memory>, skips usage tracking
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你还记得我最喜欢的饮品是什么茶吗？' }],
      source: { kind: 'user', rpcId: 'fix2-tombstone' },
    }))
    await agent.whenIdle()
    const turn1Injected = extractAvenloMemoryTexts(adapter.requests[0]!).join('\n')
    expect(turn1Injected).toContain('<memory_forgotten_tombstone>')
    expect(turn1Injected).not.toContain('<recalled_memory>')
    expect(usageSpy).not.toHaveBeenCalled()

    // Turn 2: Owner re-records a fresh post-forget grounded fact -> stays GROUNDED_HIGH and preserves <recalled_memory>
    await new Promise(resolve => setTimeout(resolve, 15))
    const reopenStore = await MemoryStore.open(memDir)
    cleanups.push(() => { reopenStore.close() })
    const freshDrink = (await reopenStore.remember({
      category: 'user_fact',
      text: '我最喜欢的饮品现在换成了热美式咖啡',
      scope: { kind: 'global' },
      source: { kind: 'owner-ui', operationId: 'op-fix2-readd', detail: 're-added', nature: 'reported' },
    }, { sessionId: sid }, undefined, { allowTombstoneResurrection: true })).record!

    recallSpy.mockResolvedValueOnce({
      text: `<recalled_memory>\n${JSON.stringify([{ category: 'user_fact', scope: 'global', text: freshDrink.text }])}\n</recalled_memory>`,
      ids: [freshDrink.id],
      topScore: 0.9,
    })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '你还记得我最喜欢的饮品是什么吗？' }],
      source: { kind: 'user', rpcId: 'fix2-grounded' },
    }))
    await agent.whenIdle()
    const turn2Injected = extractAvenloMemoryTexts(adapter.requests[1]!).at(-1) ?? ''
    expect(turn2Injected).toContain('<recalled_memory>')
    expect(turn2Injected).toContain('热美式咖啡')
    expect(turn2Injected).not.toContain('<memory_forgotten_tombstone>')
  })

  it('[Post-Arch Fix 3] re-checks utilityScoreOf inside mutate lock so concurrent causal_regression prevents short_term promotion', async () => {
    const dir = await makeTempDir('avenlo-fix3-utility-lock-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sid = SessionId('sess-fix3')
    const view: MemoryView = { sessionId: sid }

    const shortA = (await store.remember({
      category: 'user_fact',
      text: '临时灰度网关端口为 9103，仅本次压测期间使用',
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'shortA', nature: 'reported' },
    }, view)).record!
    const shortB = (await store.remember({
      category: 'user_fact',
      text: '临时联调代理端口为 9104，仅本次回放期间使用',
      tier: 'short_term',
      reusableKind: 'ephemeral',
      trustTier: 'T2_CONSOLIDATED',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'shortB', nature: 'reported' },
    }, view)).record!

    // Reach reuse threshold (2) without promoting (skipShortTermPromotion: true), utilityScore starts at 0 >= 0
    await store.recordMatchedUsage([shortA.id, shortB.id], view, undefined, { skipShortTermPromotion: true })
    await store.recordMatchedUsage([shortA.id, shortB.id], view, undefined, { skipShortTermPromotion: true })
    expect(store.get(shortA.id)?.tier).toBe('short_term')
    expect(store.get(shortB.id)?.tier).toBe('short_term')

    // Race 1: promoteShortTermOnFeedback passes pre-lock check, then concurrent causal_regression fires while queued on this.pending
    const blocker1 = store.remember({
      category: 'user_fact',
      text: '排队占位写入一：触发并发 causal_regression 降低 shortA 效用',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [3], detail: 'blocker1', nature: 'reported' },
    }, view, undefined, {
      beforeCommit: () => {
        store.recordRetrievalFeedback({ kind: 'causal_regression', recordIds: [shortA.id] })
      },
    })
    const promoPromise = store.promoteShortTermOnFeedback([shortA.id])
    const [, promotedCount] = await Promise.all([blocker1, promoPromise])
    expect(promotedCount).toBe(0)
    expect(store.get(shortA.id)?.tier).toBe('short_term')

    // Race 2: recordMatchedUsage (auto-promote path) also re-checks utilityScoreOf inside mutate lock and keeps returned row short_term
    const blocker2 = store.remember({
      category: 'user_fact',
      text: '排队占位写入二：触发并发 causal_regression 降低 shortB 效用',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [4], detail: 'blocker2', nature: 'reported' },
    }, view, undefined, {
      beforeCommit: () => {
        store.recordRetrievalFeedback({ kind: 'causal_regression', recordIds: [shortB.id] })
      },
    })
    const usagePromise = store.recordMatchedUsage([shortB.id], view)
    const [, returnedRows] = await Promise.all([blocker2, usagePromise])
    expect(returnedRows[0]?.tier).toBe('short_term')
    expect(store.get(shortB.id)?.tier).toBe('short_term')

    // Reopen from SQLite to confirm neither short_term record was persisted as long_term
    const reopened = await MemoryStore.open(dir)
    cleanups.push(() => { reopened.close() })
    expect(reopened.get(shortA.id)?.tier).toBe('short_term')
    expect(reopened.get(shortB.id)?.tier).toBe('short_term')
  })
})
