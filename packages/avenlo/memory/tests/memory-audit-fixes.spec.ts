import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs } from '../src/core-db.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import type { ResolvedMemoryEmbedding } from '../src/embedding.ts'
import { closeEpisodicTimelineDb } from '../src/episodic-timeline.ts'
import * as memoryPlugin from '../src/index.ts'
import { matchDeliveredCoreRecords } from '../src/index-prestep-helpers.ts'
import { emptyPreferences } from '../src/preferences.ts'
import { closeRuntimeDb } from '../src/runtime-db.ts'
import { SemanticIndex } from '../src/semantic.ts'
import { MemoryRecallEngine } from '../src/store-recall.ts'
import { MemoryUsageTracker } from '../src/store-usage.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord, MemoryView } from '../src/types.ts'
import { getOwnerMemoryUi } from './memory-test-helpers.ts'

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
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  closeAllCoreDbs()
  for (const dir of tempDirs.splice(0)) {
    closeRuntimeDb(dir)
    closeRuntimeDb(join(dir, 'avenlo'))
    closeEpisodicTimelineDb(dir)
    closeEpisodicTimelineDb(join(dir, 'avenlo'))
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo'))
    if (!resolve(dir).startsWith(`${resolve(tmpdir())}${sep}avenlo-audit-fix-`)) {
      throw new Error(`unexpected cleanup dir: ${dir}`)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

class QueuedReplyAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly replies: string[] = []

  queue(...texts: string[]): void {
    this.replies.push(...texts)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 8192 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = this.replies.shift() ?? '收到，我将按照要求继续处理。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeRecord(id: string, text: string): MemoryRecord {
  const now = '2026-12-20T08:00:00.000Z'
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'user_fact',
    text,
    status: 'active',
    scope: { kind: 'global' },
    source: { sessionId: SessionId('sess-seed'), seqs: [1], detail: 'seed', nature: 'reported' },
    createdAt: now,
    lastUsedAt: now,
    approvedBy: 'direct',
    useCount: 0,
  }
}

describe('Long-term memory core audit fixes', () => {
  it('[P0] resolvedEmbedding.mode === "lexical" guarantees zero network calls while explicit local embedding still runs even if recallStrategy is "lexical"', async () => {
    const sid = SessionId('sess-lexical-strategy')
    const view: MemoryView = { sessionId: sid }
    const drizzleRec = makeRecord('rec-drizzle', '后端数据库迁移脚本统一采用 Drizzle ORM 协议执行')
    const teaRec = makeRecord('rec-tea', '平时工作间隙喜欢喝无糖乌龙茶')
    const doc: MemoryDocument = {
      format: 2,
      cautious: false,
      records: [drizzleRec, teaRec],
      drafts: [],
      approvals: [],
      evolutions: [],
    }
    const prefs = emptyPreferences()
    const lexicalEmbedding: ResolvedMemoryEmbedding = { mode: 'lexical' }
    const embedBatchSpy = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]))
    const localEmbedding: ResolvedMemoryEmbedding = {
      mode: 'local',
      fingerprint: 'local-spy-fp',
      embedBatch: embedBatchSpy,
    }

    // 1. Direct MemoryRecallEngine.selectHybridRecallCandidates gates vector recall strictly on resolvedEmbedding.mode === 'lexical'
    const engine = new MemoryRecallEngine()
    const semanticIndex = new SemanticIndex()
    const usageTracker = new MemoryUsageTracker()
    const semanticRecallSpy = vi.spyOn(semanticIndex, 'recall')
    const selection = await engine.selectHybridRecallCandidates({
      snapshotDoc: doc,
      snapshotPrefs: prefs,
      query: 'Drizzle ORM 迁移脚本',
      resolvedView: view,
      limit: 5,
      readOnly: true,
      resolvedEmbedding: lexicalEmbedding,
      recallStrategy: 'model-first',
      semanticIndex,
      usageTracker,
      liveMemories: () => doc,
      livePreferences: () => prefs,
      contentGeneration: () => 1,
      prefsGeneration: () => 1,
      getLiveRecord: id => doc.records.find(r => r.id === id),
    })
    expect(selection.mode).toBe('keyword')
    expect(selection.reason).toBe('embedding-unconfigured')
    expect(selection.selectedIds).toContain(drizzleRec.id)
    expect(semanticRecallSpy).not.toHaveBeenCalled()

    // Explicit local embedding is NOT killed by recallStrategy: 'lexical'
    const hybridSelection = await engine.selectHybridRecallCandidates({
      snapshotDoc: doc,
      snapshotPrefs: prefs,
      query: 'Drizzle ORM 迁移脚本',
      resolvedView: view,
      limit: 5,
      readOnly: true,
      resolvedEmbedding: localEmbedding,
      recallStrategy: 'lexical',
      semanticIndex,
      usageTracker,
      liveMemories: () => doc,
      livePreferences: () => prefs,
      contentGeneration: () => 1,
      prefsGeneration: () => 1,
      getLiveRecord: id => doc.records.find(r => r.id === id),
    })
    expect(hybridSelection.selectedIds).toContain(drizzleRec.id)
    expect(semanticRecallSpy).toHaveBeenCalledTimes(1)

    // 2. MemoryStore with resolvedEmbedding.mode === 'lexical' skips embedding in recall, pre-step & warmVectorsAsync
    const dir = await makeTempDir('avenlo-audit-fix-lexical-')
    const store = await MemoryStore.open(
      dir,
      {},
      () => view,
      undefined,
      undefined,
      () => lexicalEmbedding,
    )
    cleanups.push(() => { store.close() })
    const saved = (await store.remember({
      category: 'user_fact',
      text: '生产环境构建前必须运行 Drizzle ORM 迁移校验',
      scope: { kind: 'global' },
      source: { sessionId: SessionId('sess-seed-store'), seqs: [1], detail: 'seed', nature: 'reported' },
    }, view)).record
    expect(saved).toBeDefined()

    const detailed = await store.recallDetailed('Drizzle ORM 迁移', view, undefined, 5, undefined, { readOnly: true })
    expect(detailed.mode).toBe('keyword')
    expect(detailed.reason).toBe('embedding-unconfigured')
    expect(detailed.records.map(r => r.id)).toContain(saved!.id)

    const preStepRecalled = await store.renderRecalledContextAsyncDetailed(
      sid, new Set(), 'Drizzle ORM 迁移', view, undefined, 3, undefined, undefined, undefined, new Set(),
    )
    expect(preStepRecalled.ids).toContain(saved!.id)

    const warmRes = await store.warmVectorsAsync(undefined, 16)
    expect(warmRes).toEqual({ warmed: 0, skipped: true })

    // 3. Live agent/pre-step with embeddingMode: 'lexical' makes 0 HTTP embedding fetches
    const home = await makeTempDir('avenlo-audit-fix-prestep-lex-')
    vi.stubEnv('DSH_HOME', home)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('lexical embeddingMode must never call embedding fetch'))
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(TokenMeter)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memoryPlugin, {
      embeddingMode: 'lexical',
      localEmbedding: { endpoint: 'http://127.0.0.1:11434/v1/embeddings', model: 'bge-m3', dimensions: 1024 },
    })
    const adapter = new QueuedReplyAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('sess-prestep-lexical'), { provider: 'mock', model: 'mock' })
    const ui = getOwnerMemoryUi(ctx)
    const sig = new AbortController().signal

    await ui.remember(agent, '部署流水线核心依赖库为 Drizzle ORM 迁移工具', 'user_fact', 'global', undefined, sig)
    await new Promise(r => setTimeout(r, 15))
    for (let i = 1; i <= 5; i += 1) {
      await ui.remember(agent, `日常常规偏好第${String(i)}条：保持文档整洁并按时提交代码`, 'user_fact', 'global', undefined, sig)
    }

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '部署流水线用什么 Drizzle 迁移工具？' }],
      source: { kind: 'user', rpcId: 'lex-prestep-1' },
    }))
    await agent.whenIdle()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(JSON.stringify(adapter.requests.at(-1)?.messages ?? [])).toContain('<recalled_memory>')
  })

  it('[P1] matchDeliveredCoreRecords matches single-term exact hit inside 1-3 delivered core records even when total corpus N >= 10', async () => {
    const dir = await makeTempDir('avenlo-audit-fix-bm25-')
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sid = SessionId('sess-bm25-delivered')
    const view: MemoryView = { sessionId: sid }

    const coreAllergy = (await store.remember({
      category: 'user_fact',
      text: 'Allergic to hazelnuts in desserts',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: 'core-1', nature: 'reported' },
    }, view)).record!
    const coreEditor = (await store.remember({
      category: 'user_fact',
      text: 'Prefers Neovim with Lua configuration',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: 'core-2', nature: 'reported' },
    }, view)).record!

    // Seed 10 additional approved records so full corpus N >= 12 (where full-corpus threshold would be 1.2)
    for (let i = 0; i < 10; i += 1) {
      await store.remember({
        category: 'user_fact',
        text: `Background workspace note number ${String(i + 1)} covering routine schedule items`,
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [10 + i], detail: `bg-${String(i)}`, nature: 'reported' },
      }, view)
    }
    expect(store.listApproved(view).length).toBeGreaterThanOrEqual(12)

    const deliveredIds = new Set([coreAllergy.id, coreEditor.id])
    // Single-term exact hit ("hazelnuts") in a 2-record delivered subset has IDF ~0.9808 (< 1.2) and MUST match!
    const hits = matchDeliveredCoreRecords(store, deliveredIds, view, 'hazelnuts', 4)
    expect(hits.map(r => r.id)).toEqual([coreAllergy.id])

    // Unrelated query still produces 0 false matches
    const misses = matchDeliveredCoreRecords(store, deliveredIds, view, 'kubernetes', 4)
    expect(misses).toEqual([])
  })

  it('[P1] persisted per-session mutedIds survive MemoryStore close & reopen, session dispose, and unmute cleanly', async () => {
    const dir = await makeTempDir('avenlo-audit-fix-muted-')
    const sid = SessionId('sess-muted-persist')
    const view: MemoryView = { sessionId: sid }

    const store1 = await MemoryStore.open(dir)
    try {
      const r1 = (await store1.remember({
        category: 'user_fact',
        text: '偏好使用深色主题编辑器界面',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [1], detail: 'm1', nature: 'reported' },
      }, view)).record!
      const r2 = (await store1.remember({
        category: 'user_fact',
        text: '习惯清晨喝一杯黑咖啡提神',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [2], detail: 'm2', nature: 'reported' },
      }, view)).record!

      store1.muteRecordForSession(sid, r1.id)
      store1.muteRecordForSession(sid, r2.id)
      expect(store1.getSessionPolicy(sid)).toEqual({ mutedIds: [r1.id, r2.id] })

      // Simulated session dispose (keepPersistedMuted: true) clears RAM entry while preserving persisted mutedIds
      store1.clearSessionPolicy(sid, { keepPersistedMuted: true })
      expect(store1.getSessionPolicy(sid)).toEqual({ mutedIds: [r1.id, r2.id] })
      store1.close()

      // Reopen store after Host restart -> mutedIds are hydrated from SQLite memory_meta
      const store2 = await MemoryStore.open(dir)
      try {
        expect(store2.getSessionPolicy(sid)).toEqual({ mutedIds: [r1.id, r2.id] })
        const appliedAfterRestart = store2.applySessionPolicyToView({ sessionId: sid })
        expect(appliedAfterRestart.mutedIds?.has(r1.id)).toBe(true)
        expect(appliedAfterRestart.mutedIds?.has(r2.id)).toBe(true)

        // Unmuting one record after restart preserves the other and persists across a second restart
        store2.unmuteRecordForSession(sid, r1.id)
        expect(store2.getSessionPolicy(sid)).toEqual({ mutedIds: [r2.id] })
      } finally {
        store2.close()
      }

      const store3 = await MemoryStore.open(dir)
      try {
        expect(store3.getSessionPolicy(sid)).toEqual({ mutedIds: [r2.id] })

        // Full clearSessionPolicy(sid) removes persisted mutedIds
        store3.clearSessionPolicy(sid)
        expect(store3.getSessionPolicy(sid)).toEqual({ mutedIds: [] })
      } finally {
        store3.close()
      }

      const store4 = await MemoryStore.open(dir)
      cleanups.push(() => { store4.close() })
      expect(store4.getSessionPolicy(sid)).toEqual({ mutedIds: [] })
    } finally {
      store1.close()
    }
  })
})
