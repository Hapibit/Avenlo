import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { BudgetLedger, getOrCreateStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs, closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { readMemoryOpsSince } from '../src/ops-log.ts'
import { normalizeCommitmentKey, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { createRuntimeVectorCache, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
import type { StorePersistenceEngine } from '../src/store-persistence.ts'
import { MemoryTombstoneStore } from '../src/tombstone-abstention.ts'
import type { MemoryId, MemoryView } from '../src/types.ts'

const dirs: string[] = []

afterEach(async () => {
  closeAllCoreDbs()
  for (const dir of dirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('Phase A Core SQLite L4 Invariants (avenlo-core.sqlite)', () => {
  it('L4-1: consolidates ALL 14 legacy memory files into a single avenlo-core.sqlite with ZERO legacy .json/.jsonl or secondary .sqlite files', async () => {
    const dir = await makeTempDir('avenlo-l4-single-db-')
    const sid = SessionId('l4-single-sess')
    const wsId = WorkspaceId('l4-single-ws')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }

    const store = await MemoryStore.open(dir)
    try {
      // 1. Primary memory + preferences + recent note + ops log
      const recA = (await store.remember({
        category: 'user_fact',
        text: '后端默认使用 Node 22 原生 SQLite 单库架构',
        scope: { kind: 'workspace', workspaceId: wsId },
        source: { sessionId: sid, seqs: [1], detail: '用户口述', nature: 'reported' },
      }, view)).record!
      const recB = (await store.remember({
        category: 'user_fact',
        text: '我对芒果严重过敏，订餐要避开',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [2], detail: '用户口述', nature: 'reported' },
      }, view)).record!
      await store.setOwnerPreference(recA.id, { pinned: true, importance: 90 }, null, new AbortController().signal)
      await store.appendRecent({
        text: '刚确认完单库收口方案',
        source: { sessionId: sid, seqs: [3], detail: '近期要点', nature: 'reported' },
        sharing: 'session',
        memoryIds: [recA.id],
      }, undefined, view)
      await store.appendRecent({
        text: '跨会话公开的今日里程碑要点',
        source: { sessionId: sid, seqs: [5], detail: '公开近期要点', nature: 'reported' },
        sharing: 'shared',
      }, undefined, view)

      // 2. Cue buffer
      await store.recordUserCue(sid, 4, '我平时写完代码习惯跑一遍全量单测')
      await store.idle()

      // 3. Prospective commitment
      await store.v3.prospective.add({
        triggerType: 'topic_mention',
        condition: '发布上线',
        actionPrompt: '先执行数据库备份与验收检查',
        workspaceId: String(wsId),
      })

      // 4. Tombstone + episodic purge via forget
      await store.forget(recB.id, undefined, undefined, view)

      // 5. Budget ledger
      const ledger = getOrCreateStoreBudgetLedger(dir)
      ledger.grant('day:2026-12-21', 10, 100)
      const res = ledger.reserve('day:2026-12-21', 1)
      expect(res.allowed).toBe(true)

      // 6. Runtime vector cache
      const runtimeDb = new MemoryRuntimeDb(dir, { coreDb: store.getCoreDb() })
      const vecCache = createRuntimeVectorCache(runtimeDb)
      expect(vecCache.saveEmbedding(recA.id, 'rev-1', 'embed-v1', [0.6, 0.8])).toBe(true)
      vecCache.close()
      runtimeDb.close()
    } finally {
      store.close()
    }

    // Verify disk layout: ONLY avenlo-core.sqlite (+ optional WAL/SHM + optional files/ Markdown export), ZERO legacy files!
    const coreDbPath = resolveCoreDbPath(dir)
    expect(existsSync(coreDbPath)).toBe(true)
    const entries = readdirSync(dir)
    const forbiddenLegacyNames = [
      'memories.json',
      'memories.format1.backup.json',
      'recent.json',
      'memory-preferences.json',
      'cues.json',
      'tombstones.json',
      'prospective.json',
      'ripple-dismissals.json',
      'commit-head.json',
      'memory-index.sqlite',
      'episodic.sqlite',
      'memory-budget.sqlite',
      'memory-vectors.sqlite',
    ]
    for (const name of forbiddenLegacyNames) {
      expect(entries, `legacy file ${name} must not exist`).not.toContain(name)
    }
    expect(entries.filter(name => name.endsWith('.json') || name.endsWith('.jsonl'))).toEqual([])
    expect(entries.filter(name => name.endsWith('.sqlite'))).toEqual(['avenlo-core.sqlite'])

    // Verify all tables populated inside the single avenlo-core.sqlite
    const coreDb = openCoreDb(coreDbPath)
    try {
      const counts = coreDb.withRead((_db, prepare) => ({
        memories: (prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c,
        recent: (prepare('SELECT COUNT(*) AS c FROM memory_recent_notes').get() as { c: number }).c,
        prefs: (prepare('SELECT COUNT(*) AS c FROM memory_preferences').get() as { c: number }).c,
        cues: (prepare('SELECT COUNT(*) AS c FROM memory_cues').get() as { c: number }).c,
        tombstones: (prepare('SELECT COUNT(*) AS c FROM memory_tombstones').get() as { c: number }).c,
        commitments: (prepare("SELECT COUNT(*) AS c FROM commitments WHERE kind = 'prospective'").get() as { c: number }).c,
        ops: (prepare('SELECT COUNT(*) AS c FROM memory_ops').get() as { c: number }).c,
        episodic: (prepare('SELECT COUNT(*) AS c FROM episodic_events').get() as { c: number }).c,
        budget: (prepare('SELECT COUNT(*) AS c FROM am_budget').get() as { c: number }).c,
        vectors: (prepare('SELECT COUNT(*) AS c FROM node_vectors').get() as { c: number }).c,
      }), null)
      expect(counts).not.toBeNull()
      expect(counts!.memories).toBe(2)
      expect(counts!.recent).toBe(2)
      const noteScopes = coreDb.withRead((_db, prepare) => (
        prepare('SELECT scope_kind, shared FROM memory_recent_notes ORDER BY shared ASC').all() as { scope_kind: string; shared: number }[]
      ), [])
      expect(noteScopes).toEqual([
        { scope_kind: 'session', shared: 0 },
        { scope_kind: 'global', shared: 1 },
      ])
      expect(counts!.prefs).toBe(1)
      expect(counts!.cues).toBe(1)
      expect(counts!.tombstones).toBe(1)
      expect(counts!.commitments).toBe(1)
      expect(counts!.ops).toBeGreaterThanOrEqual(3)
      expect(counts!.episodic).toBeGreaterThanOrEqual(1)
      expect(counts!.budget).toBeGreaterThanOrEqual(1)
      expect(counts!.vectors).toBe(1)
    } finally {
      coreDb.close()
    }
  })

  it('L4-2: 500 incremental forgets keep DB size bounded (no full-ledger rewrite amplification) and atomically commit tombstones + episodic purge + ops', async () => {
    const dir = await makeTempDir('avenlo-l4-500-forgets-')
    const sid = SessionId('l4-scale-sess')
    const view: MemoryView = { sessionId: sid }
    const store = await MemoryStore.open(dir)
    const ids: MemoryId[] = []
    try {
      for (let i = 0; i < 500; i += 1) {
        const res = await store.remember({
          category: 'user_fact',
          text: `编号 ${String(i)} 工程实验参数记录 token_${String(i).padStart(4, '0')}`,
          scope: { kind: 'global' },
          source: { sessionId: sid, seqs: [i + 1], detail: `seed-${String(i)}`, nature: 'reported' },
        }, view)
        ids.push(res.record!.id)
      }
      store.getCoreDb().checkpointWal('TRUNCATE')
      const sizeAfterSeed = statSync(resolveCoreDbPath(dir)).size

      // Forget all 500 records one by one (each single BEGIN IMMEDIATE tx updates 1 memory row + 1 tombstone + episodic purge + 1 op)
      const startMs = performance.now()
      for (const id of ids) {
        await store.forget(id, undefined, undefined, view)
      }
      const elapsedMs = performance.now() - startMs
      store.getCoreDb().checkpointWal('TRUNCATE')
      const sizeAfterForgets = statSync(resolveCoreDbPath(dir)).size

      expect(store.listApproved(view)).toEqual([])
      expect(store.v3.tombstones.list().length).toBe(500)
      // Episodic timeline must have ZERO surviving episodes linked to forgotten IDs
      const survivingEpisodes = store.v3.episodic.queryEpisodes({ query: '工程实验参数记录', limit: 20 })
      expect(survivingEpisodes).toEqual([])
      const ops = await readMemoryOpsSince(dir, 0)
      expect(ops.filter(o => o.op === 'FORGET')).toHaveLength(500)
      // Bounded O(N) final DB size without quadratic rewrite bloat (< 6 MB total for 500 records + 500 tombstones + 1000 ops)
      expect(sizeAfterForgets).toBeLessThan(Math.max(sizeAfterSeed * 4, 6 * 1024 * 1024))
      // Incremental row writes must complete briskly (< 15s even on Windows CI)
      expect(elapsedMs).toBeLessThan(15_000)
    } finally {
      store.close()
    }
  }, 30_000)

  it('L4-3: SQLite triggers never delete persona_insights (preserving pinned=1 & hierarchy), clear 100% of orphan evidence, and idempotently upgrade legacy triggers', async () => {
    const dir = await makeTempDir('avenlo-l4-trigger-cascade-')
    const sid = SessionId('l4-trigger-sess')
    const view: MemoryView = { sessionId: sid }
    const store = await MemoryStore.open(dir)
    try {
      const recA = (await store.remember({
        category: 'user_fact',
        text: '我对虾蟹贝类海鲜严重过敏',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [1], detail: 'user', nature: 'reported' },
      }, view)).record!
      const recB = (await store.remember({
        category: 'user_fact',
        text: '平时饮食偏好清淡少油',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [2], detail: 'user', nature: 'reported' },
      }, view)).record!
      const recC = (await store.remember({
        category: 'user_fact',
        text: '硬删除级联触发器验证事实',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [3], detail: 'user', nature: 'reported' },
      }, view)).record!

      // Seed persona_insights & persona_insight_evidence inside the same avenlo-core.sqlite:
      // - insight_unpinned_update: pinned=0, depends ONLY on recA -> kept as row, marked demoted & weight<=0.5
      // - insight_pinned_update: pinned=1, depends ONLY on recA -> NEVER deleted/demoted, marked needs_review & weight preserved
      // - insight_shared: pinned=0, depends on recA + recB -> needs_review on recA forget, demoted on recB forget
      // - insight_no_mem_ev: has_memory_evidence = 0 -> untouched
      // - insight_pinned_delete: pinned=1, depends ONLY on recC -> NEVER deleted on hard DELETE, marked needs_review
      // - insight_unpinned_delete: pinned=0, depends ONLY on recC -> kept as row, marked demoted & weight<=0.5 on hard DELETE
      const now = Date.now()
      store.getCoreDb().withImmediateTx((_db, prepare) => {
        const insInsight = prepare(`
          INSERT INTO persona_insights (id, text, source, weight, pinned, enabled, has_memory_evidence, evidence_status, created_at, updated_at, payload_json)
          VALUES (?, ?, 'memory', ?, ?, 1, ?, 'grounded', ?, ?, '{}')
        `)
        const insEvidence = prepare(`
          INSERT INTO persona_insight_evidence (insight_id, memory_id) VALUES (?, ?)
        `)
        insInsight.run('insight_unpinned_update', '用户海鲜过敏体质', 3.0, 0, 1, now, now)
        insEvidence.run('insight_unpinned_update', recA.id)

        insInsight.run('insight_pinned_update', '置顶海鲜过敏提醒', 5.0, 1, 1, now, now)
        insEvidence.run('insight_pinned_update', recA.id)

        insInsight.run('insight_shared', '饮食健康注意清单', 4.0, 0, 1, now, now)
        insEvidence.run('insight_shared', recA.id)
        insEvidence.run('insight_shared', recB.id)

        insInsight.run('insight_no_mem_ev', '来自纯对话风格观察的特质', 2.0, 0, 0, now, now)

        insInsight.run('insight_pinned_delete', '置顶硬删除保护画像', 6.0, 1, 1, now, now)
        insEvidence.run('insight_pinned_delete', recC.id)

        insInsight.run('insight_unpinned_delete', '非置顶硬删除测试画像', 3.0, 0, 1, now, now)
        insEvidence.run('insight_unpinned_delete', recC.id)
      })

      type InsightRow = { id: string; pinned: number; weight: number; evidence_status: string | null }
      const readInsights = () => store.getCoreDb().withRead((_db, prepare) => (
        prepare('SELECT id, pinned, weight, evidence_status FROM persona_insights ORDER BY id').all() as InsightRow[]
      ), [] as InsightRow[])

      // 1. Forget recA -> clears recA evidence (0% orphans), preserves ALL insight rows, protects pinned=1!
      await store.forget(recA.id, undefined, undefined, view)
      const recAEvidence = store.getCoreDb().withRead((_db, prepare) => (
        (prepare('SELECT COUNT(*) AS c FROM persona_insight_evidence WHERE memory_id = ?').get(recA.id) as { c: number }).c
      ), -1)
      expect(recAEvidence).toBe(0)
      const afterForgetA = new Map(readInsights().map(r => [r.id, r]))
      expect(afterForgetA.get('insight_unpinned_update')).toMatchObject({ evidence_status: 'demoted', weight: 0.5 })
      expect(afterForgetA.get('insight_pinned_update')).toMatchObject({ pinned: 1, evidence_status: 'needs_review', weight: 5.0 })
      expect(afterForgetA.get('insight_shared')).toMatchObject({ evidence_status: 'needs_review', weight: 4.0 })
      expect(afterForgetA.get('insight_no_mem_ev')).toMatchObject({ evidence_status: 'grounded', weight: 2.0 })

      // 2. Forget recB -> removes last evidence of insight_shared -> demoted without physical DELETE
      await store.forget(recB.id, undefined, undefined, view)
      const afterForgetB = new Map(readInsights().map(r => [r.id, r]))
      expect(afterForgetB.get('insight_shared')).toMatchObject({ evidence_status: 'demoted', weight: 0.5 })
      expect(afterForgetB.get('insight_pinned_update')).toMatchObject({ evidence_status: 'needs_review', weight: 5.0 })

      // 3. Hard DELETE recC -> fires trg_memories_cascade_persona_evidence_delete without physical DELETE
      store.getCoreDb().withImmediateTx((_db, prepare) => {
        prepare('DELETE FROM memories WHERE id = ?').run(recC.id)
      })
      const afterHardDeleteC = new Map(readInsights().map(r => [r.id, r]))
      expect(afterHardDeleteC.get('insight_pinned_delete')).toMatchObject({ pinned: 1, evidence_status: 'needs_review', weight: 6.0 })
      expect(afterHardDeleteC.get('insight_unpinned_delete')).toMatchObject({ evidence_status: 'demoted', weight: 0.5 })
      const remainingEvidence = store.getCoreDb().withRead((_db, prepare) => (
        (prepare('SELECT COUNT(*) AS c FROM persona_insight_evidence').get() as { c: number }).c
      ), -1)
      expect(remainingEvidence).toBe(0)
    } finally {
      store.close()
    }

    // 4. Legacy DB upgrade: manually install old destructive DELETE FROM persona_insights triggers,
    //    reopen via openCoreDb -> triggers MUST upgrade idempotently so pinned=1 survives forget!
    const legacyDir = await makeTempDir('avenlo-l4-legacy-trigger-upgrade-')
    const legacyDbPath = resolveCoreDbPath(legacyDir)
    const { DatabaseSync } = await import('node:sqlite')
    const legacyDb = openCoreDb(legacyDbPath)
    legacyDb.withImmediateTx((db) => {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_memories_cascade_persona_evidence_update;
        CREATE TRIGGER trg_memories_cascade_persona_evidence_update
        AFTER UPDATE OF status ON memories
        WHEN NEW.status IN ('deleted', 'invalidated')
        BEGIN
          DELETE FROM persona_insight_evidence WHERE memory_id = NEW.id;
          DELETE FROM persona_insights WHERE has_memory_evidence = 1;
        END;
        DROP TRIGGER IF EXISTS trg_memories_cascade_persona_evidence_delete;
        CREATE TRIGGER trg_memories_cascade_persona_evidence_delete
        AFTER DELETE ON memories
        BEGIN
          DELETE FROM persona_insight_evidence WHERE memory_id = OLD.id;
          DELETE FROM persona_insights WHERE has_memory_evidence = 1;
        END;
      `)
    })
    legacyDb.close()
    closeAllCoreDbs()

    // Reopen through openCoreDb -> initAvenloCoreSchema upgrades triggers atomically
    const upgraded = openCoreDb(legacyDbPath)
    try {
      const now = Date.now()
      upgraded.withImmediateTx((_db, prepare) => {
        prepare(`
          INSERT INTO memories (id, status, category, kind, scope_kind, scope_id, text, updated_at, payload_json)
          VALUES ('legacy-m1', 'active', 'user_fact', 'profile', 'global', NULL, 'legacy fact', ?, '{}')
        `).run(new Date(now).toISOString())
        prepare(`
          INSERT INTO persona_insights (id, text, source, weight, pinned, enabled, has_memory_evidence, evidence_status, created_at, updated_at, payload_json)
          VALUES ('legacy-pinned', '置顶老库画像', 'memory', 5.0, 1, 1, 1, 'grounded', ?, ?, '{}')
        `).run(now, now)
        prepare('INSERT INTO persona_insight_evidence (insight_id, memory_id) VALUES (?, ?)').run('legacy-pinned', 'legacy-m1')
        prepare("UPDATE memories SET status = 'deleted' WHERE id = 'legacy-m1'").run()
      })
      const triggerSqls = upgraded.withRead((_db, prepare) => (
        prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_memories_cascade_%'").all() as { sql: string }[]
      ), [])
      expect(triggerSqls).toHaveLength(2)
      for (const row of triggerSqls) {
        expect(row.sql).not.toContain('DELETE FROM persona_insights')
      }
      const survived = upgraded.withRead((_db, prepare) => (
        prepare('SELECT id, pinned, evidence_status, weight FROM persona_insights WHERE id = ?').get('legacy-pinned') as {
          id: string
          pinned: number
          evidence_status: string
          weight: number
        } | undefined
      ), undefined)
      expect(survived).toEqual({ id: 'legacy-pinned', pinned: 1, evidence_status: 'needs_review', weight: 5.0 })
    } finally {
      upgraded.close()
    }
    // Verify clean close without leaving locked raw DatabaseSync handles
    const checkRaw = new DatabaseSync(legacyDbPath, { readOnly: true })
    checkRaw.close()
  })

  it('L4-4: unified commitments + commitment_tombstones blocks late utterance_started_at zombie resurrection (0% zombies) across resolve, cancel, and remove', async () => {
    const dir = await makeTempDir('avenlo-l4-commitments-zombie-')
    const store = new ProspectiveMemoryStore(dir)
    try {
      const t0 = 1_780_000_000_000
      // 1. Resolve -> late utterance from before resolve is blocked
      const trig1 = await store.add({
        triggerType: 'topic_mention',
        condition: '部署生产环境',
        actionPrompt: '检查回滚脚本与环境变量',
        utteranceStartedAt: t0,
        createdAt: new Date(t0).toISOString(),
      })
      expect(trig1.droppedByTombstone).not.toBe(true)
      expect((await store.resolve(trig1.id))?.status).toBe('resolved')
      const resolvedAtMs = Date.now()

      const zombie1 = await store.add({
        triggerType: 'topic_mention',
        condition: '部署生产环境',
        actionPrompt: '检查回滚脚本与环境变量',
        utteranceStartedAt: resolvedAtMs - 1_000,
      })
      expect(zombie1.droppedByTombstone).toBe(true)
      expect(store.list({ status: 'armed' })).toHaveLength(0)

      // 2. Cancel -> late utterance from before cancel is blocked
      const tNew = resolvedAtMs + 5_000
      const trig2 = await store.add({
        triggerType: 'before_action',
        condition: '提交 PR',
        actionPrompt: '运行 oxlint 与 typecheck',
        utteranceStartedAt: tNew,
        createdAt: new Date(tNew).toISOString(),
      })
      expect(trig2.droppedByTombstone).not.toBe(true)
      expect((await store.cancel(trig2.id))?.status).toBe('resolved')
      const cancelledStatus = openCoreDb(dir).withRead((_db, prepare) => (
        prepare('SELECT status FROM commitments WHERE id = ?').get(trig2.id) as { status?: string } | undefined
      )?.status, '')
      expect(cancelledStatus).toBe('cancelled')
      const cancelledAtMs = Date.now()

      const zombie2 = await store.add({
        triggerType: 'before_action',
        condition: '提交 PR',
        actionPrompt: '运行 oxlint 与 typecheck',
        utteranceStartedAt: cancelledAtMs - 500,
      })
      expect(zombie2.droppedByTombstone).toBe(true)
      expect(store.list({ status: 'armed' })).toHaveLength(0)

      // 3. Remove -> late utterance from before remove is blocked
      const trig3 = await store.add({
        triggerType: 'topic_mention',
        condition: '周会汇报',
        actionPrompt: '同步性能基准数据',
        utteranceStartedAt: cancelledAtMs + 1_000,
      })
      expect(await store.remove(trig3.id)).toBe(true)
      const removedAtMs = Date.now()

      const zombie3 = await store.add({
        triggerType: 'topic_mention',
        condition: '周会汇报',
        actionPrompt: '同步性能基准数据',
        utteranceStartedAt: removedAtMs - 500,
      })
      expect(zombie3.droppedByTombstone).toBe(true)
      expect(store.list({ status: 'armed' })).toHaveLength(0)

      // 4. Genuinely NEW utterance strictly AFTER tombstone resolved_at IS allowed to re-arm!
      const freshAfterMs = removedAtMs + 10_000
      const legitimate = await store.add({
        triggerType: 'topic_mention',
        condition: '周会汇报',
        actionPrompt: '同步性能基准数据',
        utteranceStartedAt: freshAfterMs,
        createdAt: new Date(freshAfterMs).toISOString(),
      })
      expect(legitimate.droppedByTombstone).not.toBe(true)
      expect(store.list({ status: 'armed' }).map(t => t.id)).toEqual([legitimate.id])

      // Verify tombstones persisted inside avenlo-core.sqlite commitment_tombstones table
      const tombCount = openCoreDb(dir).withRead((_db, prepare) => (
        (prepare('SELECT COUNT(*) AS c FROM commitment_tombstones').get() as { c: number }).c
      ), 0)
      expect(tombCount).toBe(3)
    } finally {
      store.close()
    }
  })

  it('L4-5: canonical cross-package normalized_key blocks late prospective zombies from todo/promise tombstones and writes matching keys for companion/pet', async () => {
    const dir = await makeTempDir('avenlo-l4-cross-kind-norm-')
    const coreDb = openCoreDb(dir)
    const store = new ProspectiveMemoryStore(dir, { coreDb })
    try {
      const t0 = 1_780_100_000_000
      const t1 = t0 + 60_000

      // 1. Completed 'todo' tombstone written by pet/companion using canonical space-stripped key 'buymilk'
      expect(normalizeCommitmentKey('buy milk')).toBe('buymilk')
      expect(normalizeCommitmentKey('写周报，加性能指标')).toBe('写周报加性能指标')
      coreDb.withImmediateTx((_db, prepare) => {
        prepare(`
          INSERT INTO commitment_tombstones (id, commitment_id, kind, normalized_key, text, resolved_at, reason, source)
          VALUES ('ctomb_todo_milk', 'todo_milk_1', 'todo', 'buymilk', 'buy milk', ?, 'done', 'pet-todo')
        `).run(t1)
        prepare(`
          INSERT INTO commitments (
            id, kind, status, text, normalized_key, source, created_at, updated_at, resolved_at, meta_json
          ) VALUES ('promise_q4_1', 'promise', 'done', 'send Q4 report', 'sendq4report', 'companion-life', ?, ?, ?, '{}')
        `).run(t0 - 10_000, t1, t1)
      })

      // Late prospective add from t0 < t1 must be blocked across kinds -> 0% zombie resurrection
      const zombieFromTodo = await store.add({
        triggerType: 'topic_mention',
        condition: 'shopping',
        actionPrompt: 'buy milk',
        utteranceStartedAt: t0,
      })
      expect(zombieFromTodo.droppedByTombstone).toBe(true)

      const zombieExactTodo = await store.add({
        triggerType: 'topic_mention',
        condition: 'buy milk',
        actionPrompt: 'buy milk',
        utteranceStartedAt: t0,
      })
      expect(zombieExactTodo.droppedByTombstone).toBe(true)

      const zombieFromPromise = await store.add({
        triggerType: 'topic_mention',
        condition: 'monday',
        actionPrompt: 'send Q4 report',
        utteranceStartedAt: t0,
      })
      expect(zombieFromPromise.droppedByTombstone).toBe(true)
      expect(store.list({ status: 'armed' })).toHaveLength(0)

      // 2. Cancelling a prospective trigger writes canonical space/punctuation-stripped normalized_key for companion/pet
      const trigger = await store.add({
        triggerType: 'topic_mention',
        condition: '写周报',
        actionPrompt: '写周报，加性能指标',
        utteranceStartedAt: t1 + 5_000,
      })
      expect(trigger.droppedByTombstone).not.toBe(true)
      expect((await store.cancel(trigger.id))?.status).toBe('resolved')

      const persisted = coreDb.withRead((_db, prepare) => ({
        commitment: prepare('SELECT normalized_key, text, status FROM commitments WHERE id = ?').get(trigger.id) as {
          normalized_key?: string
          text?: string
          status?: string
        } | undefined,
        tombstone: prepare('SELECT kind, normalized_key, text FROM commitment_tombstones WHERE commitment_id = ?').get(trigger.id) as {
          kind?: string
          normalized_key?: string
          text?: string
        } | undefined,
      }), { commitment: undefined, tombstone: undefined })

      expect(persisted.commitment?.status).toBe('cancelled')
      expect(persisted.commitment?.normalized_key).toBe('写周报加性能指标')
      expect(persisted.tombstone?.kind).toBe('prospective')
      expect(persisted.tombstone?.normalized_key).toBe('写周报加性能指标')

      // 3. Also verify split condition + actionPrompt ('写周报' + '加性能指标') produces identical canonical key
      const splitTrigger = await store.add({
        triggerType: 'topic_mention',
        condition: '写周报',
        actionPrompt: '加性能指标',
        utteranceStartedAt: Date.now() + 5_000,
      })
      expect(splitTrigger.droppedByTombstone).not.toBe(true)
      expect((await store.cancel(splitTrigger.id))?.status).toBe('resolved')
      const splitTombKey = coreDb.withRead((_db, prepare) => (
        prepare('SELECT normalized_key FROM commitment_tombstones WHERE commitment_id = ?').get(splitTrigger.id) as
          | { normalized_key?: string }
          | undefined
      )?.normalized_key, '')
      expect(splitTombKey).toBe('写周报加性能指标')
    } finally {
      store.close()
      coreDb.close()
    }
  })

  it('L4-6: rollback after recordForgetInTx or bumpPolicyEpochInTx never poisons tombstone cache or leaks rolled-back epoch', async () => {
    const dir = await makeTempDir('avenlo-l4-tx-rollback-invariants-')
    const coreDb = openCoreDb(dir)
    const tombstones = new MemoryTombstoneStore(dir, coreDb)
    const peerTombstones = new MemoryTombstoneStore(dir, coreDb)
    const ledger = new BudgetLedger({ coreDb })
    try {
      // Prime tombstone cache at initial revision before rollback
      expect(tombstones.list()).toEqual([])
      expect(ledger.getPolicyEpoch()).toBe(0)
      expect(ledger.getGeneration()).toBe(0)

      // 1. Roll back a transaction that called recordForgetInTx + bumpPolicyEpochInTx
      expect(() => {
        coreDb.withImmediateTx((db, prepare) => {
          const bumped = ledger.bumpPolicyEpochInTx(db, prepare)
          expect(bumped).toBe(1)
          tombstones.recordForgetInTx(db, prepare, [{
            id: 'mem-rolled-back-1' as MemoryId,
            text: '我住在杭州市西湖区文三路',
            scope: { kind: 'global' },
            category: 'user_fact',
          }], 'rollback-test')
          throw new Error('simulated mid-transaction failure')
        })
      }).toThrow('simulated mid-transaction failure')

      // Immediately after rollback, neither tombstone nor policy epoch was persisted or cached
      expect(tombstones.list()).toEqual([])
      expect(tombstones.isTombstoned('我住在杭州市西湖区文三路', { kind: 'global' })).toBe(false)
      expect(ledger.getPolicyEpoch()).toBe(0)
      expect(ledger.getGeneration()).toBe(0)

      // 2. Commit a DIFFERENT tombstone via a peer store, advancing SQLite tombstones_rev to prevRev + 1
      await peerTombstones.recordForget([{
        id: 'mem-real-forget-2' as MemoryId,
        text: '我对青霉素严重过敏',
        scope: { kind: 'global' },
        category: 'user_fact',
      }], 'real-forget')

      // Original store MUST reload committed rev=1 from SQLite instead of serving rolled-back cache at rev=1
      expect(tombstones.list()).toHaveLength(1)
      expect(tombstones.isTombstoned('我住在杭州市西湖区文三路', { kind: 'global' })).toBe(false)
      expect(tombstones.isTombstoned('我对青霉素严重过敏', { kind: 'global' })).toBe(true)

      // 3. Subsequent BudgetLedger write (which runs MAX(epoch, memEpoch)) MUST NOT leak rolled-back epoch 1
      const grant = ledger.grant('day:2026-12-24', 500, 1000)
      expect(grant.applied).toBe(true)
      expect(ledger.getPolicyEpoch()).toBe(0)
      expect(ledger.getGeneration()).toBe(0)

      // Next real epoch bump advances cleanly from 0 -> 1 (not 1 -> 2)
      expect(ledger.bumpPolicyEpoch()).toBe(1)
      expect(ledger.getPolicyEpoch()).toBe(1)
      expect(ledger.getGeneration()).toBe(1)
    } finally {
      ledger.close()
      peerTombstones.close()
      tombstones.close()
      coreDb.close()
    }
  })

  it('L4-7: mid-tx and COMMIT rollbacks in runDualDocCommit, mutate, mutateRecent, and commitOwnerPreference leave all in-memory state and recallEngine uncorrupted', async () => {
    const dir = await makeTempDir('avenlo-l4-store-persistence-rollback-')
    const sid = SessionId('l4-rollback-sess')
    const view: MemoryView = { sessionId: sid }
    const sig = new AbortController().signal
    const store = await MemoryStore.open(dir)
    try {
      const recA = (await store.remember({
        category: 'user_fact',
        text: '我习惯在周末早晨喝手冲耶加雪菲咖啡',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [1], detail: 'seed-a', nature: 'reported' },
      }, view, sig)).record!
      await store.appendRecent({
        text: '初始近期要点基准记录',
        source: { sessionId: sid, seqs: [2], detail: 'recent-seed', nature: 'reported' },
        sharing: 'shared',
      }, sig, view)
      await store.setOwnerPreference(recA.id, { pinned: false, importance: 25 }, null, sig)

      const rawPersistence: unknown = Reflect.get(store, 'persistence')
      const persistence = rawPersistence as StorePersistenceEngine
      // Prime recallEngine modelIndexCache & tokenCache for recA so rollback corruption is directly observable
      persistence.applyModelIndexEntries([{
        id: recA.id,
        domain: 'daily',
        kind: 'profile',
        summary: '周末手冲咖啡偏好',
        aliases: ['yirgacheffe_rollback_sentinel'],
        tags: ['coffee_sentinel'],
        enrichedBy: 'llm',
        revisionHash: 'rev-l4-7',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }])
      expect(store.search('yirgacheffe_rollback_sentinel', undefined, 5, view).map(r => r.id)).toEqual([recA.id])

      const snapDocRev = persistence.docRev
      const snapCommitSeq = persistence.commitSeq
      const snapMemoryIds = store.listApproved(view).map(r => r.id)
      const snapRecentTexts = persistence.recent.notes.map(n => n.text)
      const snapPref = structuredClone(persistence.preferences.items)

      const assertAllUnchanged = () => {
        expect(persistence.docRev).toBe(snapDocRev)
        expect(persistence.commitSeq).toBe(snapCommitSeq)
        expect(store.listApproved(view).map(r => r.id)).toEqual(snapMemoryIds)
        expect(persistence.memories.records.find(r => r.id === recA.id)?.status).toBe('active')
        expect(persistence.recent.notes.map(n => n.text)).toEqual(snapRecentTexts)
        expect(persistence.preferences.items).toEqual(snapPref)
        expect(store.isPinned(recA.id)).toBe(false)
        expect(store.search('yirgacheffe_rollback_sentinel', undefined, 5, view).map(r => r.id)).toEqual([recA.id])
      }

      // A. Pure SQLite mid-tx RAISE(ABORT) trigger on memory_ops during runDualDocCommit (store.forget)
      //    Fires AFTER commitMemoryDocumentDiffInTx, commitRecentNotesDiffInTx, and inTxAfterPrimary!
      const coreDb = store.getCoreDb()
      coreDb.withImmediateTx((db) => {
        db.exec(`
          CREATE TRIGGER trg_test_abort_memory_ops
          BEFORE INSERT ON memory_ops
          BEGIN
            SELECT RAISE(ABORT, 'simulated-ops-trigger-abort');
          END;
        `)
      })
      try {
        await expect(store.forget(recA.id, sig, undefined, view)).rejects.toThrow('simulated-ops-trigger-abort')
        assertAllUnchanged()
        expect(store.v3.tombstones.list()).toEqual([])
      } finally {
        coreDb.withImmediateTx((db) => {
          db.exec('DROP TRIGGER IF EXISTS trg_test_abort_memory_ops;')
        })
      }

      // B. Worst-case post-body outer COMMIT failure: every SQLite statement (including nested SAVEPOINTs
      //    such as runtimeDb.purgeCards / syncRecords) finishes inside a real SQLite transaction, then fails
      //    at the outer COMMIT so SQLite rolls back; zero in-memory state or recallEngine caches may mutate.
      const originalWithImmediateTx = coreDb.withImmediateTx.bind(coreDb)
      let failNextOuterCommit = false
      let spyDepth = 0
      vi.spyOn(coreDb, 'withImmediateTx').mockImplementation(fn => originalWithImmediateTx((db, prepare) => {
        const isOuter = spyDepth === 0
        spyDepth += 1
        try {
          const result = fn(db, prepare)
          if (isOuter && failNextOuterCommit) {
            failNextOuterCommit = false
            throw new Error('simulated COMMIT failure')
          }
          return result
        } finally {
          spyDepth -= 1
        }
      }))

      // 1. runDualDocCommit (forget recA -> runs diff, recent diff, v3.recordForgetInTx, ops, purgeCards)
      failNextOuterCommit = true
      await expect(store.forget(recA.id, sig, undefined, view)).rejects.toThrow('simulated COMMIT failure')
      assertAllUnchanged()
      expect(store.v3.tombstones.list()).toEqual([])

      // 2. mutate (remember new fact -> runs diff, ops, syncRecords)
      failNextOuterCommit = true
      await expect(store.remember({
        category: 'user_fact',
        text: '这条回滚后的新记忆绝对不能留在内存中',
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [3], detail: 'rollback-remember', nature: 'reported' },
      }, view, sig)).rejects.toThrow('simulated COMMIT failure')
      assertAllUnchanged()

      // 3. mutateRecent (append new recent note -> runs commitRecentNotesDiffInTx)
      failNextOuterCommit = true
      await expect(store.appendRecent({
        text: '这条回滚后的近期要点绝对不能留在内存中',
        source: { sessionId: sid, seqs: [4], detail: 'rollback-recent', nature: 'reported' },
        sharing: 'shared',
      }, sig, view)).rejects.toThrow('simulated COMMIT failure')
      assertAllUnchanged()

      // 4. commitOwnerPreference (pin recA -> runs upsertPreferenceInTx)
      failNextOuterCommit = true
      await expect(
        store.setOwnerPreference(recA.id, { pinned: true, importance: 99 }, snapPref[0]!, sig),
      ).rejects.toThrow('simulated COMMIT failure')
      assertAllUnchanged()

      // Verify clean recovery on a subsequent non-failing commit
      vi.restoreAllMocks()
      const updatedPref = await store.setOwnerPreference(recA.id, { pinned: true, importance: 99 }, snapPref[0]!, sig)
      expect(updatedPref.pinned).toBe(true)
      expect(store.isPinned(recA.id)).toBe(true)
      expect(persistence.docRev).toBe(snapDocRev + 1)
    } finally {
      vi.restoreAllMocks()
      store.close()
    }
  })

  it('Wave 3: transient read errors never poison tombstone cache, resolveCoreDbPath handles uppercase .SQLITE, and op summary truncation is surrogate-safe', async () => {
    const dir = await makeTempDir('avenlo-wave3-memory-')
    // 1. Case-insensitive .sqlite path detection
    expect(resolveCoreDbPath(join(dir, 'CUSTOM.SQLITE'))).toBe(join(dir, 'CUSTOM.SQLITE'))
    expect(resolveCoreDbPath(join(dir, 'Mixed.Sqlite'))).toBe(join(dir, 'Mixed.Sqlite'))

    // 2. Single-read tombstone cache resilience across transient read failures
    const coreDb = openCoreDb(dir)
    const tombstones = new MemoryTombstoneStore(dir, coreDb)
    try {
      const secretText = '我对头孢类抗生素严重过敏'
      await tombstones.recordForget([{
        id: 'mem-transient-1' as MemoryId,
        text: secretText,
        scope: { kind: 'global' },
        category: 'user_fact',
      }], 'transient-test')
      expect(tombstones.list()).toHaveLength(1)
      expect(tombstones.isTombstoned(secretText, { kind: 'global' })).toBe(true)

      // Advance DB rev via a peer store, then simulate a transient SQLITE_BUSY/read error on tombstones
      const peer = new MemoryTombstoneStore(dir, coreDb)
      const secondText = '我的银行卡密码绝对不要记住'
      await peer.recordForget([{
        id: 'mem-transient-2' as MemoryId,
        text: secondText,
        scope: { kind: 'global' },
        category: 'user_fact',
      }], 'peer-forget')

      const withReadSpy = vi.spyOn(coreDb, 'withRead').mockReturnValue(undefined)
      try {
        expect(tombstones.list()).toHaveLength(1)
        expect(tombstones.isTombstoned(secretText, { kind: 'global' })).toBe(true)
      } finally {
        withReadSpy.mockRestore()
      }

      // After transient error clears, cache was NOT poisoned at the new rev and reloads both tombstones
      expect(tombstones.list()).toHaveLength(2)
      expect(tombstones.isTombstoned(secretText, { kind: 'global' })).toBe(true)
      expect(tombstones.isTombstoned(secondText, { kind: 'global' })).toBe(true)

      // 2b. Unlinking or replacing the DB without memory_meta must clear stale cache
      const dbPath = resolveCoreDbPath(dir)
      const wipeDb = async () => {
        closeCoreDb(dir)
        await Promise.all([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(p => rm(p, { force: true })))
      }
      await wipeDb()
      expect(tombstones.list()).toHaveLength(0)
      expect(tombstones.isTombstoned(secretText, { kind: 'global' })).toBe(false)
      await tombstones.recordForget([{ id: 'mem-transient-3' as MemoryId, text: secretText, scope: { kind: 'global' }, category: 'user_fact' }], 'recreate-test')
      expect(tombstones.list()).toHaveLength(1)
      await wipeDb()
      const bareDb = new DatabaseSync(dbPath)
      try { bareDb.exec('CREATE TABLE unrelated_only (id INTEGER PRIMARY KEY)') } finally { bareDb.close() }
      expect(tombstones.list()).toHaveLength(0)
      expect(tombstones.isTombstoned(secretText, { kind: 'global' })).toBe(false)
    } finally {
      coreDb.close()
    }

    // 3. Surrogate-safe memory_ops.summary truncation at 160 UTF-16 code units
    const storeDir = await makeTempDir('avenlo-wave3-summary-')
    const store = await MemoryStore.open(storeDir)
    const sid = SessionId('wave3-summary-sess')
    const wsId = WorkspaceId('wave3-summary-ws')
    const view: MemoryView = { sessionId: sid, workspaceId: wsId }
    try {
      const textWithBoundaryEmoji = `${'a'.repeat(159)}🚀suffix`
      await store.remember({
        category: 'user_fact',
        text: textWithBoundaryEmoji,
        scope: { kind: 'global' },
        source: { sessionId: sid, seqs: [1], detail: 'surrogate-test', nature: 'reported' },
      }, view)
      const ops = await readMemoryOpsSince(storeDir, 0)
      const opSummary = ops.at(-1)?.summary
      expect(opSummary).toBe('a'.repeat(159))
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(opSummary ?? '')).toBe(false)
    } finally {
      store.close()
    }

    // 4. ProspectiveMemoryStore sibling post-COMMIT invariant: failed COMMIT never poisons in-memory cache
    const prospDir = await makeTempDir('avenlo-prosp-commit-fail-')
    const prospDb = openCoreDb(prospDir)
    const { ProspectiveMemoryStore } = await import('../src/prospective-memory.ts')
    const prosp = new ProspectiveMemoryStore(prospDir, { coreDb: prospDb })
    try {
      const seeded = await prosp.add({
        triggerType: 'topic_mention',
        condition: '发版检查',
        actionPrompt: '先核对数据库迁移回滚脚本',
      })
      expect(prosp.list()).toHaveLength(1)

      const origWithTx = prospDb.withImmediateTx.bind(prospDb)
      vi.spyOn(prospDb, 'withImmediateTx').mockImplementation(fn =>
        origWithTx((rawDb, prepare) => {
          fn(rawDb, prepare)
          throw new Error('SQLITE_FULL: simulated prospective COMMIT failure')
        }))

      await expect(prosp.add({
        triggerType: 'topic_mention',
        condition: '失败前瞻',
        actionPrompt: '绝不该留在内存缓存里',
      })).rejects.toThrow(/simulated prospective COMMIT failure/iu)
      await expect(prosp.resolve(seeded.id)).rejects.toThrow(/simulated prospective COMMIT failure/iu)
      await expect(prosp.remove(seeded.id)).rejects.toThrow(/simulated prospective COMMIT failure/iu)

      vi.restoreAllMocks()
      const cachedAfterFail = prosp.list()
      expect(cachedAfterFail).toHaveLength(1)
      expect(cachedAfterFail[0]?.id).toBe(seeded.id)
      expect(cachedAfterFail[0]?.status).toBe('armed')
    } finally {
      prospDb.close()
    }
  })
})
