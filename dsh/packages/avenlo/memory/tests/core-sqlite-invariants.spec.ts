import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { getOrCreateStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeAllCoreDbs, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { readMemoryOpsSince } from '../src/ops-log.ts'
import { normalizeCommitmentKey, ProspectiveMemoryStore } from '../src/prospective-memory.ts'
import { createRuntimeVectorCache, MemoryRuntimeDb } from '../src/runtime-db.ts'
import { MemoryStore } from '../src/store.ts'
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
      expect(counts!.recent).toBe(1)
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

  it('L4-3: SQLite triggers physically delete orphan persona_insights in the exact same forget/delete transaction (0% orphans)', async () => {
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
      // - insight_orphan_update: depends ONLY on recA (has_memory_evidence = 1) -> MUST be physically deleted when recA is forgotten
      // - insight_shared: depends on recA + recB (has_memory_evidence = 1) -> survives recA forget, deleted when recB is forgotten
      // - insight_no_mem_ev: has_memory_evidence = 0 -> MUST NEVER be deleted by memory cascade triggers
      // - insight_orphan_delete: depends ONLY on recC (has_memory_evidence = 1) -> MUST be physically deleted on hard DELETE FROM memories
      const now = Date.now()
      store.getCoreDb().withImmediateTx((_db, prepare) => {
        const insInsight = prepare(`
          INSERT INTO persona_insights (id, text, source, weight, pinned, enabled, has_memory_evidence, created_at, updated_at, payload_json)
          VALUES (?, ?, 'memory', 1.0, 0, 1, ?, ?, ?, '{}')
        `)
        const insEvidence = prepare(`
          INSERT INTO persona_insight_evidence (insight_id, memory_id) VALUES (?, ?)
        `)
        insInsight.run('insight_orphan_update', '用户海鲜过敏体质', 1, now, now)
        insEvidence.run('insight_orphan_update', recA.id)

        insInsight.run('insight_shared', '饮食健康注意清单', 1, now, now)
        insEvidence.run('insight_shared', recA.id)
        insEvidence.run('insight_shared', recB.id)

        insInsight.run('insight_no_mem_ev', '来自纯对话风格观察的特质', 0, now, now)

        insInsight.run('insight_orphan_delete', '硬删除测试派生画像', 1, now, now)
        insEvidence.run('insight_orphan_delete', recC.id)
      })

      // 1. Forget recA -> fires trg_memories_cascade_persona_evidence_update in the EXACT same forget transaction!
      await store.forget(recA.id, undefined, undefined, view)
      const afterForgetA = store.getCoreDb().withRead((_db, prepare) => ({
        insights: (prepare('SELECT id FROM persona_insights ORDER BY id').all() as { id: string }[]).map(r => r.id),
        recAEvidence: (prepare('SELECT COUNT(*) AS c FROM persona_insight_evidence WHERE memory_id = ?').get(recA.id) as { c: number }).c,
      }), { insights: [], recAEvidence: -1 })
      expect(afterForgetA.recAEvidence).toBe(0)
      expect(afterForgetA.insights).not.toContain('insight_orphan_update')
      expect(afterForgetA.insights).toContain('insight_shared')
      expect(afterForgetA.insights).toContain('insight_no_mem_ev')

      // 2. Forget recB -> removes last evidence of insight_shared -> physically deleted too!
      await store.forget(recB.id, undefined, undefined, view)
      const afterForgetB = store.getCoreDb().withRead((_db, prepare) => (
        (prepare('SELECT id FROM persona_insights ORDER BY id').all() as { id: string }[]).map(r => r.id)
      ), [] as string[])
      expect(afterForgetB).not.toContain('insight_shared')
      expect(afterForgetB).toContain('insight_no_mem_ev')

      // 3. Hard DELETE recC -> fires trg_memories_cascade_persona_evidence_delete!
      store.getCoreDb().withImmediateTx((_db, prepare) => {
        prepare('DELETE FROM memories WHERE id = ?').run(recC.id)
      })
      const afterHardDeleteC = store.getCoreDb().withRead((_db, prepare) => (
        (prepare('SELECT id FROM persona_insights ORDER BY id').all() as { id: string }[]).map(r => r.id)
      ), [] as string[])
      expect(afterHardDeleteC).toEqual(['insight_no_mem_ev'])
    } finally {
      store.close()
    }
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
})
