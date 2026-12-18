/**
 * Sprint E (Poteto Rule 2: RED-before-GREEN) memory regression suite verifying:
 * - P1-M1: `FORGET` / `EXPIRE` / `REVERT` updates SQLite `meta.commit_seq` so cross-process sync never lags
 * - P1-M2: `sameContentRevision` detects ALL Memory 4.0 field mutations (`reuseCount`, `occurredFrom/To`, `conflictGroupId`)
 * - P1-M3: `avenloMemoryActivity` does NOT miscount `<study_review_due>` / `<memory_context>` lines when `<recalled_memory>` is absent
 * - P2-M1: `MemoryUsageTracker.reconcileFromDisk` preserves unflushed `dirtyMemoHarnessState`
 * - P2-M2: `CueBuffer` refreshes cross-process `cues.json` mutations on read
 * - P2-M3: `MemoryStore.open` startup `reconcileForgottenState` prunes residual `recent.json` & `cues.json`
 * - P2-M4: `consolidateCues` refreshes `activeSnapshot` after LLM returns when `commitSeq` advanced
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CueBuffer } from '../src/cues.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { closeEpisodicTimelineDb, withEpisodicDb } from '../src/episodic-db.ts'
import * as memory from '../src/index.ts'
import { consolidateCues, MemoryUiRemote } from '../src/remote.ts'
import { memoryActivityProjection } from '../src/session-activity-projection.ts'
import { MemoryStore } from '../src/store.ts'
import type { StorePersistenceEngine } from '../src/store-persistence.ts'
import { applyCausalRollbackInDocument } from '../src/store-lifecycle.ts'
import { hasNonUsageMemoryDocumentChanges, MemoryUsageTracker, upgradeLegacyMemoryDocument } from '../src/store-usage.ts'
import { MemoryRuntimeDb } from '../src/runtime-db.ts'
import type { MemoryId, MemoryRecord } from '../src/types.ts'

function makeBaseRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  const id = 'mem-sprint-e-1' as MemoryId
  return {
    id,
    factId: id,
    category: 'user_fact',
    text: '使用 pnpm 作为包管理器',
    source: { kind: 'session', sessionId: SessionId('sess-e'), seqs: [1], detail: '工作区固定 pnpm@11', nature: 'reported' },
    scope: { kind: 'global' },
    createdAt: '2026-12-18T12:00:00.000Z',
    lastUsedAt: '2026-12-18T12:00:00.000Z',
    useCount: 1,
    status: 'active',
    approvedBy: 'owner',
    ...overrides,
  }
}

function makeDoc(records: MemoryRecord[]): MemoryDocument {
  return {
    format: 2,
    cautious: false,
    records,
    drafts: [],
    approvals: [],
    evolutions: [],
  }
}

describe('Sprint E Memory Poteto Regressions (P1-M1..M3 + P2-M1)', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    for (const fn of cleanups.splice(0).reverse()) await fn()
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('P1-M1: forget advances SQLite meta.commit_seq to match the committed mutation sequence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-m1-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })

    const sig = new AbortController().signal
    const view = { sessionId: SessionId('sess-e1') }
    const saved = await store.remember({
      category: 'user_fact',
      text: '偏好使用暗色主题编辑器',
      source: { kind: 'session', sessionId: SessionId('sess-e1'), seqs: [1], detail: '深色模式护眼', nature: 'reported' },
    }, view, sig)
    expect(saved.state).toBe('active')
    const createdId = saved.record!.id

    const dbBefore = new MemoryRuntimeDb(dir)
    cleanups.push(() => { dbBefore.close() })
    const seqBeforeForget = dbBefore.getMetaCommitSeq()
    expect(seqBeforeForget).toBeGreaterThan(0)

    await store.forget(createdId, sig)

    const dbAfter = new MemoryRuntimeDb(dir)
    cleanups.push(() => { dbAfter.close() })
    const seqAfterForget = dbAfter.getMetaCommitSeq()
    // SQLite meta.commit_seq MUST advance on forget so next write / cross-process read sees the exact watermark!
    expect(seqAfterForget).toBeGreaterThan(seqBeforeForget)
  })

  it('P1-M2: hasNonUsageMemoryDocumentChanges detects Memory 4.0 field mutations (reuseCount, occurredFrom/To, conflictGroupId, detail, valueScore)', () => {
    const base = makeBaseRecord({
      reuseCount: 1,
      occurredFrom: '2026-01-01T00:00:00.000Z',
      occurredTo: '2026-06-01T00:00:00.000Z',
      conflictGroupId: 'grp-1',
      valueScore: 50,
    })
    const prevDoc = makeDoc([base])

    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, reuseCount: 2 }]))).toBe(true)
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, occurredFrom: '2026-02-01T00:00:00.000Z' }]))).toBe(true)
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, occurredTo: '2026-12-01T00:00:00.000Z' }]))).toBe(true)
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, conflictGroupId: 'grp-2' }]))).toBe(true)
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, valueScore: 85 }]))).toBe(true)
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, scene: 'editor-theme' }]))).toBe(true)
    // Pure usage-only fields (`useCount`, `lastUsedAt`) MUST still be ignored
    expect(hasNonUsageMemoryDocumentChanges(prevDoc, makeDoc([{ ...base, useCount: 99, lastUsedAt: '2026-12-19T00:00:00.000Z' }]))).toBe(false)
  })

  it('P1-M3: avenloMemoryActivity counts 0 recalled items when recall-sourced message only contains <study_review_due> or v3 context blocks', () => {
    const init = memoryActivityProjection.init()
    const studyOnlyEvent = {
      seq: 1,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'msg-study-only',
        role: 'user',
        source: { kind: 'avenlo-memory', form: 'recall' },
        content: [{
          type: 'text',
          text: [
            '<study_review_due>',
            '- 动态规划状态转移复习（到期）',
            '- 红黑树旋转不变量（到期）',
            '- Dijkstra 负权边限制（到期）',
            '</study_review_due>',
          ].join('\n'),
        }],
      },
    } as unknown as SessionEvent

    const next = memoryActivityProjection.apply(init, studyOnlyEvent)
    expect(next.view.recalledCount).toBe(0)

    // Genuine <recalled_memory> items MUST still be counted accurately
    const genuineRecallEvent = {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'msg-genuine-recall',
        role: 'user',
        source: { kind: 'avenlo-memory', form: 'recall' },
        content: [{
          type: 'text',
          text: '<recalled_memory>\n[{"id":"m1","text":"A"},{"id":"m2","text":"B"}]\n</recalled_memory>\n<study_review_due>\n- X\n</study_review_due>',
        }],
      },
    } as unknown as SessionEvent

    const afterGenuine = memoryActivityProjection.apply(next, genuineRecallEvent)
    expect(afterGenuine.view.recalledCount).toBe(2)
  })

  it('P2-M1: MemoryUsageTracker.reconcileFromDisk preserves unflushed dirtyMemoHarnessState', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2-'))
    dirs.push(dir)
    const db = new MemoryRuntimeDb(dir)
    cleanups.push(() => { db.close() })
    const tracker = new MemoryUsageTracker()
    const doc = makeDoc([makeBaseRecord()])

    // Simulate failed SQLite write on feedback -> marks dirtyMemoHarnessState = true
    const failingDb = {
      setMetaValue: () => false,
      getPersistenceFailureCount: () => 0,
      updateRetrievalUtility: () => 'error' as const,
      upsertBeliefStatesBatch: () => false,
    } as unknown as MemoryRuntimeDb
    tracker.recordRetrievalFeedback(failingDb, { kind: 'hit_helpful', recordIds: ['mem-sprint-e-1' as MemoryId] })
    const beforeReconcile = tracker.getRetrievalHarnessState()
    expect(beforeReconcile.stats.helpful).toBeGreaterThan(0)

    // Disk SQLite has empty/stale memo_harness_state; reconcileFromDisk MUST NOT clobber unflushed dirty state!
    tracker.reconcileFromDisk(db, doc)
    expect(tracker.getRetrievalHarnessState().stats.helpful).toBe(beforeReconcile.stats.helpful)
  })

  it('P2-M2: CueBuffer refreshes cross-process cues.json mutations on read without local writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2m2-'))
    dirs.push(dir)
    const bufA = await CueBuffer.open(dir)
    const bufB = await CueBuffer.open(dir)
    cleanups.push(() => { bufA.close(); bufB.close() })

    const sid = SessionId('sess-cross-cue')
    await bufA.recordUserMessage(sid, 1, '我习惯以后写脚本都默认开启严格类型检查')
    await bufA.idle()

    expect(bufB.listUnconsolidated(sid)).toHaveLength(1)
    expect(bufB.getStatus(sid).count).toBe(1)
  })

  it('P2-M3: MemoryStore.open startup reconcileForgottenState prunes residual recent.json and cues.json for deleted records', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2m3-'))
    dirs.push(dir)
    const sig = new AbortController().signal
    const sid = SessionId('sess-crash-forget')
    const view = { sessionId: sid }

    const seed = await MemoryStore.open(dir)
    const saved = await seed.remember({
      category: 'user_fact',
      text: '对花生和芒果严重过敏，订餐时必须避开',
      source: { sessionId: sid, seqs: [1], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    const targetId = saved.record!.id
    await seed.appendRecent({
      text: '刚记录了：对花生和芒果严重过敏，订餐时必须避开',
      source: { sessionId: sid, seqs: [1], detail: 'seed', nature: 'reported' },
      sharing: 'session',
      memoryIds: [targetId],
    }, sig)
    await seed.recordUserCue(sid, 1, '我以后订餐记住对花生和芒果严重过敏，必须避开')
    await seed.idle()
    seed.close()

    // Simulate crash right after authoritative memories.json marked the record deleted,
    // leaving stale recent.json and cues.json behind on disk.
    const memPath = join(dir, 'memories.json')
    const rawMem = JSON.parse(await readFile(memPath, 'utf8')) as { records: Array<{ id: string; status: string }> }
    for (const rec of rawMem.records) {
      if (rec.id === targetId) rec.status = 'deleted'
    }
    await writeFile(memPath, JSON.stringify(rawMem, null, 2), 'utf8')

    const reopened = await MemoryStore.open(dir)
    cleanups.push(() => { reopened.close() })

    expect(reopened.recentNotes(view)).toHaveLength(0)
    expect(reopened.listUnconsolidatedCues(sid)).toHaveLength(0)
    // Verify the pruned recent.json was persisted to disk as well
    const rawRecent = JSON.parse(await readFile(join(dir, 'recent.json'), 'utf8')) as { notes: unknown[] }
    expect(rawRecent.notes).toHaveLength(0)
  })

  it('P2-M4: consolidateCues refreshes activeSnapshot after LLM returns when commitSeq advanced concurrently', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2m4-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(SessionId('sprint-e-p2m4-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const store = await MemoryStore.open(join(home, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })
    const view = { sessionId: root.session.id }

    const msg1 = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖' }],
      source: { kind: 'user', rpcId: 'sprint-e-p2m4-u1' },
    }), { surfaceOp: 'append' })
    await store.recordUserCue(root.session.id, msg1.seq, '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖')
    await store.idle()

    // Concurrent remember commits the exact preference WHILE the consolidation LLM call is in flight.
    vi.spyOn(root, 'tryGenerateEphemeral').mockImplementationOnce(async () => {
      await store.remember({
        category: 'user_fact',
        text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
        source: { sessionId: root.session.id, seqs: [msg1.seq], detail: 'concurrent', nature: 'reported' },
        scope: { kind: 'global' },
        topic: '咖啡偏好',
      }, view, sig)
      return {
        kind: 'text',
        text: JSON.stringify([{
          category: 'user_fact',
          text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
          seqs: [msg1.seq],
          scope: 'global',
          topic: '咖啡偏好',
        }]),
      }
    })

    const res = await consolidateCues({
      ctx,
      store,
      sessionId: root.session.id,
      trigger: 'manual',
      signal: sig,
      observe: async () => ({ events: root.session.snapshotEvents(), [Symbol.dispose]() {} }),
    })

    expect(res.skippedReason).toBeUndefined()
    // Because activeSnapshot refreshed after LLM returned, the gate sees the concurrent record and reinforces it!
    expect(res.committed).toHaveLength(0)
    const active = store.listApproved(view)
    expect(active).toHaveLength(1)
    expect(active[0]?.reuseCount).toBe(1)
  })

  it('BlindReview P2-6: MemoryUiRemote.consolidateNow(sessionA) does NOT drain unrelated sessionB avenlo-pet:voice cues', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2-6-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(UserQuestions)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootA = await loop.create(SessionId('sess-voice-a'), { provider: 'mock', model: 'mock' })
    const rootB = await loop.create(SessionId('sess-voice-b'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const store = await MemoryStore.open(join(home, 'avenlo', 'memory'))
    cleanups.push(() => { store.close() })

    const cueA = await store.recordEphemeralCue({
      petId: 'voice',
      sessionId: rootA.session.id,
      userText: '我平时偏好用 TypeScript 写命令行工具，不要用 Python',
    }, sig)
    const cueB = await store.recordEphemeralCue({
      petId: 'voice',
      sessionId: rootB.session.id,
      userText: '我平时偏好用 Rust 写系统服务，不要用 Java',
    }, sig)
    await store.idle()
    expect(cueA).toBeDefined()
    expect(cueB).toBeDefined()
    expect(store.listPendingPetSessionIds()).toContain(`avenlo-pet:voice:${rootA.session.id}`)
    expect(store.listPendingPetSessionIds()).toContain(`avenlo-pet:voice:${rootB.session.id}`)

    const spyB = vi.spyOn(rootB, 'tryGenerateEphemeral').mockResolvedValue({
      kind: 'text',
      text: JSON.stringify([{ category: 'user_fact', text: '在 B 会话固定用 Rust 写命令行工具', seqs: [0], scope: 'global' }]),
    })
    vi.spyOn(rootA, 'tryGenerateEphemeral').mockResolvedValue({ kind: 'text', text: '[]' })

    const remote = new MemoryUiRemote(
      ctx,
      store,
      {} as never,
      sig,
      async () => ({ events: rootA.session.snapshotEvents(), [Symbol.dispose]() {} }),
    )
    Object.defineProperty(ctx, 'invocation', { value: { peer: { principal: { kind: 'owner' } } }, configurable: true })

    await remote.consolidateNow(rootA.session.id, 'manual', sig)

    // Session A's own voice cue drains, while Session B's voice cue bucket MUST remain untouched!
    expect(spyB).not.toHaveBeenCalled()
    expect(store.listPendingPetSessionIds()).not.toContain(`avenlo-pet:voice:${rootA.session.id}`)
    expect(store.listPendingPetSessionIds()).toContain(`avenlo-pet:voice:${rootB.session.id}`)
  })

  it('Fix A1 P1-M1: syncIfStaleOnDisk propagates setCautious, appendRecent, and setOwnerPreference across instances', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m1-'))
    dirs.push(dir)
    const storeA = await MemoryStore.open(dir)
    const storeB = await MemoryStore.open(dir)
    cleanups.push(() => { storeA.close(); storeB.close() })
    const view = { sessionId: SessionId('sess-a1-m1') }
    const written = await storeA.remember(
      { category: 'user_fact', text: '用户偏好极简深色主题', scope: { kind: 'global' }, source: { sessionId: view.sessionId, seqs: [1], detail: 'm1', nature: 'reported' } },
      view, undefined, { approval: 'owner' },
    )
    const recId = written.record!.id
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)

    await storeA.setCautious(true)
    expect(await storeA.syncIfStaleOnDisk()).toBe(false)
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)
    expect(storeB.cautious()).toBe(true)

    await storeA.appendRecent({ text: '排查跨进程同步', source: { sessionId: view.sessionId, seqs: [2], detail: 'm1', nature: 'reported' }, sharing: 'session' }, undefined, view)
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)
    expect(storeB.recentNotes(view)).toHaveLength(1)

    await storeA.setOwnerPreference(recId, { pinned: true, importance: 2 }, null, new AbortController().signal)
    expect(await storeB.syncIfStaleOnDisk()).toBe(true)
    expect(storeB.isPinned(recId)).toBe(true)
  })

  it('Fix A1 P1-M2: CueBuffer clones draft on throwing mutator and isolates throwing onChanged after commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m2-'))
    dirs.push(dir)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    cleanups.push(() => { warnSpy.mockRestore() })
    const buf = await CueBuffer.open(dir, () => { throw new Error('listener boom') })
    cleanups.push(() => { buf.close() })
    const sid = SessionId('sess-a1-m2')
    await expect(buf.recordUserMessage(sid, 1, '我喜欢喝手冲咖啡不加糖')).resolves.toBeDefined()
    await expect(buf.recordUserMessage(sid, 2, '我习惯早晨先写测试再实现功能')).resolves.toBeDefined()
    expect(warnSpy).toHaveBeenCalled()

    const reloaded = await CueBuffer.open(dir)
    cleanups.push(() => { reloaded.close() })
    expect(reloaded.allCues()).toHaveLength(2)

    let calls = 0
    await expect(reloaded.purgeMatching(() => {
      calls += 1
      if (calls === 1) return true
      throw new Error('predicate boom')
    })).rejects.toThrow('predicate boom')
    const afterFailedPurge = await CueBuffer.open(dir)
    cleanups.push(() => { afterFailedPurge.close() })
    expect(afterFailedPurge.allCues()).toHaveLength(2)
    expect(afterFailedPurge.isSeqSuppressed(sid, 1)).toBe(false)
  })

  it('Fix A1 P1-M4: closed runtimeDb keeps utility deltas dirty until DB reopens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m4-'))
    dirs.push(dir)
    const closedDb = new MemoryRuntimeDb(dir)
    closedDb.close()
    const tracker = new MemoryUsageTracker()
    const id = memoryId('card-a1-m4')
    expect(closedDb.updateRetrievalUtility([id], 0.5, -5)).toBe('closed')
    tracker.recordRetrievalFeedback(closedDb, { kind: 'hit_helpful', recordIds: [id] })
    expect(tracker.hasDirtyUsage()).toBe(true)

    const reopenedDb = new MemoryRuntimeDb(dir)
    cleanups.push(() => { reopenedDb.close() })
    tracker.prepareDirtyUsageFlush(makeDoc([]), reopenedDb)
    expect(reopenedDb.loadRetrievalStats([id]).get(id)?.utilityScore).toBe(0.5)
    expect(tracker.hasDirtyUsage()).toBe(false)
  })

  it('Fix A1 P1-M5: applyCausalRollbackInDocument validates scope across contaminated and reverify rows before mutating', () => {
    const sA = SessionId('sess-a1-a')
    const sB = SessionId('sess-a1-b')
    const seed = makeBaseRecord({ id: memoryId('seed'), factId: memoryId('f-seed'), scope: { kind: 'session', sessionId: sA }, txId: 'tx-1' })
    const outParent = makeBaseRecord({ id: memoryId('out-p'), factId: memoryId('f-out-p'), scope: { kind: 'session', sessionId: sB }, txId: 'tx-2' })
    const outChild = makeBaseRecord({ id: memoryId('out-c'), factId: memoryId('f-out-c'), scope: { kind: 'session', sessionId: sB }, txId: 'tx-3', derivedFrom: [seed.id, outParent.id] })
    const doc1 = makeDoc([seed, outParent, outChild])
    expect(() => applyCausalRollbackInDocument({
      document: doc1,
      targetTxIdOrRecordId: seed.id,
      resolvedView: { sessionId: sA },
      anchorLabelForScope: () => undefined,
    })).toThrow('拒绝越权回滚')
    expect(seed.status).toBe('active')
    expect(outChild.status).toBe('active')

    const seed2 = makeBaseRecord({ id: memoryId('seed2'), factId: memoryId('f-seed2'), scope: { kind: 'session', sessionId: sA }, txId: 'tx-1' })
    const outContam = makeBaseRecord({ id: memoryId('out-contam'), factId: memoryId('f-out-contam'), scope: { kind: 'session', sessionId: sB }, replaces: seed2.id, txId: 'tx-4' })
    const doc2 = makeDoc([seed2, outContam])
    expect(() => applyCausalRollbackInDocument({
      document: doc2,
      targetTxIdOrRecordId: seed2.id,
      resolvedView: { sessionId: sA },
      anchorLabelForScope: () => undefined,
    })).toThrow('拒绝越权回滚')
    expect(seed2.status).toBe('active')
  })

  it('Fix A1 P1-M7: syncRecords logs corrupt model_index row and still commits valid sibling cards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m7-'))
    dirs.push(dir)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    cleanups.push(() => { warnSpy.mockRestore() })
    const db1 = new MemoryRuntimeDb(dir)
    expect(db1.syncRecords([makeBaseRecord({ id: memoryId('good-1'), factId: memoryId('fg1') })], 1)).toBe(true)
    db1.close()
    const raw = new DatabaseSync(join(dir, 'memory-index.sqlite'))
    raw.prepare("INSERT INTO model_index (card_id, revision_hash, summary, aliases_json, tags_json, enriched_by, updated_at) VALUES ('bad-1', 'rev', '', '{corrupt', '[]', 'llm', '2026-01-01T00:00:00.000Z')").run()
    raw.close()
    const db2 = new MemoryRuntimeDb(dir)
    cleanups.push(() => { db2.close() })
    expect(db2.syncRecords([
      makeBaseRecord({ id: memoryId('bad-1'), factId: memoryId('fb1'), text: 'poison row' }),
      makeBaseRecord({ id: memoryId('good-2'), factId: memoryId('fg2'), text: 'valid sibling' }),
    ], 2)).toBe(true)
    expect(db2.getMetaCommitSeq()).toBe(2)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('Fix A1 P1-M8: episodic backfillFtsIfNeeded repairs partial FTS5 index inside one transaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m8-'))
    dirs.push(dir)
    const dbPath = join(dir, 'episodic.sqlite')
    cleanups.push(() => { closeEpisodicTimelineDb(dbPath) })
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE episodic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE episodic_events (id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, occurred_ms INTEGER NOT NULL, session_id TEXT NOT NULL DEFAULT '', workspace_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, summary TEXT NOT NULL, summary_hash TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]', memory_ids_json TEXT NOT NULL DEFAULT '[]', scene TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
      CREATE VIRTUAL TABLE episodic_events_fts USING fts5(event_id UNINDEXED, content);
      INSERT INTO episodic_events VALUES ('e1','2026-01-01T00:00:00Z',1,'','','note','alpha topic','h1','[]','[]','','2026-01-01T00:00:00Z');
      INSERT INTO episodic_events VALUES ('e2','2026-01-01T00:00:01Z',2,'','','note','beta topic','h2','[]','[]','','2026-01-01T00:00:01Z');
      INSERT INTO episodic_events_fts VALUES ('e1','alpha topic');
    `)
    raw.close()
    const counts = withEpisodicDb(dbPath, 'write-existing', null, h => ({
      ftsVer: (h.db.prepare("SELECT value FROM episodic_meta WHERE key = 'fts_version'").get() as { value: string }).value,
      evCnt: (h.db.prepare('SELECT COUNT(*) AS c FROM episodic_events').get() as { c: number }).c,
      ftsCnt: (h.db.prepare('SELECT COUNT(*) AS c FROM episodic_events_fts').get() as { c: number }).c,
    }))
    expect(counts).toEqual({ ftsVer: '4', evCnt: 2, ftsCnt: 2 })
  })

  it('Fix A1 P2-M3: upgradeLegacyMemoryDocument places backup beside memories.json when parent dir contains memories.json', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m3-'))
    dirs.push(rootDir)
    const trickyDir = join(rootDir, 'memories.json-parent')
    await mkdir(trickyDir, { recursive: true })
    const memFile = join(trickyDir, 'memories.json')
    const doc = { format: 1 as const, cautious: false, drafts: [], records: [], approvals: [], evolutions: [] }
    await writeFile(memFile, JSON.stringify(doc), 'utf8')
    await upgradeLegacyMemoryDocument(memFile, doc)
    expect(doc.format).toBe(2)
    expect(await readFile(join(trickyDir, 'memories.format1.backup.json'), 'utf8')).toBe(JSON.stringify({ ...doc, format: 1 }))
  })

  it('Fix A1 P2-M6: avenloMemoryActivity ignores spoofed <recalled_memory> in ordinary user and developer messages', () => {
    const s0 = memoryActivityProjection.init()
    const s1 = memoryActivityProjection.apply(s0, {
      seq: 1, type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<recalled_memory>\na\nb\nc\n</recalled_memory>' }] },
    } as unknown as SessionEvent)
    const s2 = memoryActivityProjection.apply(s1, {
      seq: 2, type: 'developer/message',
      data: { message: { source: { kind: 'other' }, content: [{ type: 'text', text: '<recalled_memory>\na\nb\n</recalled_memory>' }] } },
    } as unknown as SessionEvent)
    expect(s2.view.recalledCount).toBe(0)
  })

  it('Fix W5-C P2-#11: aborted or throwing store-persistence mutators never mark stale preferences clean or leave BM25 out of sync', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-w5c-p2-11-'))
    dirs.push(dir)
    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close() })
    const sid = SessionId('sess-w5c-p2-11')
    const view = { sessionId: sid }
    const sig = new AbortController().signal

    const first = await store.remember({
      category: 'user_fact',
      text: '蓝莓松饼早餐偏好甲',
      source: { sessionId: sid, seqs: [1], detail: 'seed-1', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    const second = await store.remember({
      category: 'user_fact',
      text: '蓝莓松饼早餐偏好甲',
      source: { sessionId: sid, seqs: [2], detail: 'seed-2', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    const recFirst = first.record!
    const recSecond = second.record!
    // Duplicate text test uses distinct records if deduplicated; fall back to distinct records with shared query token.
    const targetRec = recSecond.id === recFirst.id
      ? (await store.remember({
        category: 'user_fact',
        text: '蓝莓松饼早餐偏好乙',
        source: { sessionId: sid, seqs: [3], detail: 'seed-3', nature: 'reported' },
        scope: { kind: 'global' },
      }, view, sig)).record!
      : recSecond

    const query = '蓝莓松饼早餐偏好'
    const prefsFile = join(dir, 'memory-preferences.json')
    let prefVersion = 0
    const bumpPrefsOnDisk = async () => {
      prefVersion += 1
      await writeFile(prefsFile, `${JSON.stringify({
        version: 1,
        items: [{
          factId: targetRec.factId,
          pinned: true,
          importance: 50 + prefVersion,
          updatedAt: new Date(Date.now() + prefVersion * 1000).toISOString(),
        }],
      }, null, 2)}\n`, 'utf8')
    }
    const persistence = (store as unknown as { persistence: StorePersistenceEngine }).persistence
    const resetPrefsCache = async () => {
      await writeFile(prefsFile, `${JSON.stringify({ version: 1, items: [] }, null, 2)}\n`, 'utf8')
      expect(await store.syncIfStaleOnDisk()).toBe(true)
      expect(store.isPinned(targetRec.id)).toBe(false)
      expect(store.search(query, undefined, 5, view).map(r => r.id)).toEqual([recFirst.id, targetRec.id])
    }
    const assertDeferredAndRecoverable = async () => {
      expect(store.isPinned(targetRec.id)).toBe(false)
      expect(await store.syncIfStaleOnDisk()).toBe(true)
      expect(store.isPinned(targetRec.id)).toBe(true)
      expect(store.search(query, undefined, 5, view).map(r => r.id)).toEqual([targetRec.id, recFirst.id])
    }

    // 1. mutate: checkWriteGate rejection & throwing change()
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    await expect(store.remember({
      category: 'user_fact',
      text: '不会落盘的写门控测试记录',
      source: { sessionId: sid, seqs: [4], detail: 'gate', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig, {
      writeGate: { expectedRev: 999, policyEpoch: 0, capturedAt: new Date().toISOString() },
    })).rejects.toThrow('write gate stale')
    await assertDeferredAndRecoverable()

    await resetPrefsCache()
    await bumpPrefsOnDisk()
    await expect(persistence.mutate(() => { throw new Error('change boom') }, sig)).rejects.toThrow('change boom')
    await assertDeferredAndRecoverable()

    // 2. setCautious: abort after disk read
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    const cautiousCtrl = new AbortController()
    const origRead = (persistence as unknown as { readMemoryAndPrefs: () => Promise<unknown> }).readMemoryAndPrefs.bind(persistence)
    const readSpy = vi.spyOn(persistence as unknown as { readMemoryAndPrefs: () => Promise<unknown> }, 'readMemoryAndPrefs')
      .mockImplementationOnce(async () => {
        const snap = await origRead()
        cautiousCtrl.abort(new DOMException('aborted', 'AbortError'))
        return snap
      })
    await expect(store.setCautious(true, cautiousCtrl.signal)).rejects.toThrow()
    readSpy.mockRestore()
    await assertDeferredAndRecoverable()

    // 3. settleExpirations: verifyScope throws on in-lock recheck
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    const expiredRec = makeBaseRecord({
      id: memoryId('w5c-exp-1'),
      factId: memoryId('w5c-exp-f1'),
      text: '待过期清理临时记录',
      expiresAt: '2020-01-01T00:00:00.000Z',
    })
    persistence.memories.records.push(expiredRec)
    let verifyCalls = 0
    await expect(persistence.settleExpirations(() => {
      verifyCalls += 1
      if (verifyCalls >= 2) throw new Error('scope invalidated')
    }, sig)).rejects.toThrow('scope invalidated')
    persistence.memories.records.pop()
    await assertDeferredAndRecoverable()

    // 4. commitLegacyUsageWrite: selectRecords throws
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    await expect(persistence.commitLegacyUsageWrite(() => {
      throw new Error('select boom')
    }, sig)).rejects.toThrow('select boom')
    await assertDeferredAndRecoverable()

    // 5. runDualDocCommit (via store.forget with stale expected): prepare throws
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    await expect(store.forget(recFirst.id, sig, [{ ...recFirst, text: 'stale snapshot text' }])).rejects.toThrow()
    await assertDeferredAndRecoverable()

    // 6. mutateRecent: callback throws after newer memories.json AND memory-preferences.json appear on disk
    await resetPrefsCache()
    await bumpPrefsOnDisk()
    const memFile = join(dir, 'memories.json')
    const rawMem = JSON.parse(await readFile(memFile, 'utf8')) as { records: Array<{ id: string; text: string; status: string }> }
    const deletedSeed = { ...makeBaseRecord({ id: memoryId('w5c-ext-del'), factId: memoryId('w5c-ext-del-f'), text: '外部删除验证词条' }), status: 'deleted' }
    const extraActive = makeBaseRecord({ id: memoryId('w5c-ext-new'), factId: memoryId('w5c-ext-new-f'), text: '外部新增词条丙' })
    rawMem.records.push(deletedSeed, extraActive)
    await writeFile(memFile, `${JSON.stringify(rawMem, null, 2)}\n`, 'utf8')
    await expect(store.appendRecent({
      text: '引用已删除记忆的近期要点',
      source: { sessionId: sid, seqs: [5], detail: 'recent', nature: 'reported' },
      sharing: 'session',
      memoryIds: [memoryId('w5c-ext-del')],
    }, sig, view)).rejects.toThrow()
    // memories.json was applied to validateRecent, so BM25 cache MUST already expose the new disk record.
    expect(store.search('外部新增词条丙', undefined, 5, view).map(r => r.id)).toEqual([memoryId('w5c-ext-new')])
    // memory-preferences.json stayed deferred and stale until syncIfStaleOnDisk().
    await assertDeferredAndRecoverable()
  })
})
