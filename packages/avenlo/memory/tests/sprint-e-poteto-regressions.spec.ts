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
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx, upsertPreferenceInTx } from '../src/core-memory-dao.ts'
import { CueBuffer } from '../src/cues.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import { closeEpisodicTimelineDb, EpisodicTimelineStore } from '../src/episodic-timeline.ts'
import * as memory from '../src/index.ts'
import { consolidateCues, MemoryUiRemote } from '../src/remote.ts'
import { memoryActivityProjection } from '../src/session-activity-projection.ts'
import { MemoryStore } from '../src/store.ts'
import type { StorePersistenceEngine } from '../src/store-persistence.ts'
import { spyEphemeralLlm } from './memory-test-helpers.ts'
import { applyCausalRollbackInDocument } from '../src/store-lifecycle.ts'
import { hasNonUsageMemoryDocumentChanges, MemoryUsageTracker } from '../src/store-usage.ts'
import { MemoryRuntimeDb } from '../src/runtime-db.ts'
import type { MemoryId, MemoryRecord } from '../src/types.ts'
import { readCoreMemoryDoc } from './core-sqlite-test-helpers.ts'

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
    } as never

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
    } as never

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
    } as never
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

    // Simulate crash right after authoritative memories table marked the record deleted,
    // leaving stale memory_recent_notes and memory_cues behind in avenlo-core.sqlite.
    const existing = readCoreMemoryDoc(dir).memories.records.find(r => r.id === targetId)!
    const crashDb = openCoreDb(dir)
    crashDb.withImmediateTx((_db, prepare) => {
      upsertMemoryRecordInTx(prepare, { ...existing, status: 'deleted' })
      bumpMemoryDocRevInTx(prepare)
    })
    crashDb.close()

    const reopened = await MemoryStore.open(dir)
    cleanups.push(() => { reopened.close() })

    expect(reopened.recentNotes(view)).toHaveLength(0)
    expect(reopened.listUnconsolidatedCues(sid)).toHaveLength(0)
    // Verify the pruned memory_recent_notes was persisted to avenlo-core.sqlite as well
    expect(readCoreMemoryDoc(dir).recent.notes).toHaveLength(0)
  })

  it('P2-M4: consolidateCues refreshes activeSnapshot after LLM returns when commitSeq advanced concurrently', async () => {
    const home = await mkdtemp(join(tmpdir(), 'avenlo-sprint-e-p2m4-'))
    dirs.push(home)
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(memory)
    const loop = await mountAgentLoopTestHarness(ctx)
    const root = await loop.create(SessionId('sprint-e-p2m4-root'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const store = await MemoryStore.open(join(home, 'avenlo'))
    cleanups.push(() => { store.close() })
    const view = { sessionId: root.session.id }

    const msg1 = root.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖' }],
      source: { kind: 'user', rpcId: 'sprint-e-p2m4-u1' },
    }), { surfaceOp: 'append' })
    await store.recordUserCue(root.session.id, msg1.seq, '我平时手冲咖啡偏好浅烘耶加雪菲，不加糖')
    await store.idle()

    // Concurrent remember commits the exact preference WHILE the consolidation LLM call is in flight.
    spyEphemeralLlm(ctx).mockImplementationOnce(async () => {
      await store.remember({
        category: 'user_fact',
        text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
        source: { sessionId: root.session.id, seqs: [msg1.seq], detail: 'concurrent', nature: 'reported' },
        scope: { kind: 'global' },
        topic: '咖啡偏好',
      }, view, sig)
      return JSON.stringify([{
        category: 'user_fact',
        text: '平时手冲咖啡偏好浅烘耶加雪菲，不加糖',
        seqs: [msg1.seq],
        scope: 'global',
        topic: '咖啡偏好',
      }])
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
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'mock', model: 'mock' } })
    await ctx.plugin(UserQuestions)
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootA = await loop.create(SessionId('sess-voice-a'), { provider: 'mock', model: 'mock' })
    const rootB = await loop.create(SessionId('sess-voice-b'), { provider: 'mock', model: 'mock' })
    const sig = new AbortController().signal

    const store = await MemoryStore.open(join(home, 'avenlo'))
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

    const seenSessions: (SessionId | undefined)[] = []
    spyEphemeralLlm(ctx, async ({ sessionId }) => {
      seenSessions.push(sessionId)
      if (sessionId === rootB.session.id) {
        return JSON.stringify([{ category: 'user_fact', text: '在 B 会话固定用 Rust 写命令行工具', seqs: [0], scope: 'global' }])
      }
      return '[]'
    })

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
    expect(seenSessions).not.toContain(rootB.session.id)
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
    const raw = new DatabaseSync(resolveCoreDbPath(dir))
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
    const dbPath = resolveCoreDbPath(dir)
    cleanups.push(() => { closeEpisodicTimelineDb(dbPath) })
    const coreDb = openCoreDb(dbPath)
    coreDb.withImmediateTx((db) => {
      db.exec(`
        DELETE FROM episodic_meta WHERE key = 'fts_version';
        INSERT INTO episodic_events VALUES ('e1','2026-01-01T00:00:00Z',1,'','','note','alpha topic','h1','[]','[]','','2026-01-01T00:00:00Z');
        INSERT INTO episodic_events VALUES ('e2','2026-01-01T00:00:01Z',2,'','','note','beta topic','h2','[]','[]','','2026-01-01T00:00:01Z');
        INSERT INTO episodic_events_fts VALUES ('e1','alpha topic');
      `)
    })
    coreDb.close()
    const timeline = new EpisodicTimelineStore(dbPath)
    const counts = timeline.repairFtsIndex()
    const hits = timeline.queryEpisodes({ query: 'beta topic', limit: 5 })
    expect(hits.map(e => e.id)).toContain('e2')
    timeline.close()
    expect(counts).toEqual({ ftsVer: '4', evCnt: 2, ftsCnt: 2 })
  })

  it('Fix A1 P2-M3: resolveCoreDbPath resolves directory vs explicit .sqlite file safely even when parent dir contains .sqlite', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'avenlo-a1-m3-'))
    dirs.push(rootDir)
    const trickyDir = join(rootDir, 'avenlo-core.sqlite-parent')
    await mkdir(trickyDir, { recursive: true })
    expect(resolveCoreDbPath(trickyDir)).toBe(join(trickyDir, 'avenlo-core.sqlite'))
    const explicitFile = join(trickyDir, 'custom-core.sqlite')
    expect(resolveCoreDbPath(explicitFile)).toBe(explicitFile)
  })

  it('Fix A1 P2-M6: avenloMemoryActivity ignores spoofed <recalled_memory> in ordinary user and developer messages', () => {
    const s0 = memoryActivityProjection.init()
    const s1 = memoryActivityProjection.apply(s0, {
      seq: 1, type: 'user/message', surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<recalled_memory>\na\nb\nc\n</recalled_memory>' }] },
    } as never)
    const s2 = memoryActivityProjection.apply(s1, {
      seq: 2, type: 'developer/message',
      data: { message: { source: { kind: 'other' }, content: [{ type: 'text', text: '<recalled_memory>\na\nb\n</recalled_memory>' }] } },
    } as never)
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
    let prefVersion = 0
    const bumpPrefsOnDisk = () => {
      prefVersion += 1
      const extDb = openCoreDb(dir)
      extDb.withImmediateTx((_db, prepare) => {
        upsertPreferenceInTx(prepare, {
          factId: targetRec.factId,
          pinned: true,
          importance: 50 + prefVersion,
          updatedAt: new Date(Date.now() + prefVersion * 1000).toISOString(),
        })
      })
    }
    const rawPersistence: unknown = Reflect.get(store, 'persistence')
    const persistence = rawPersistence as StorePersistenceEngine
    const resetPrefsCache = async () => {
      const extDb = openCoreDb(dir)
      extDb.withImmediateTx((_db, prepare) => {
        prepare('DELETE FROM memory_preferences').run()
        bumpMemoryDocRevInTx(prepare)
      })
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

    // 1. mutate: checkWriteGateSync rejection & throwing change()
    await resetPrefsCache()
    bumpPrefsOnDisk()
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
    bumpPrefsOnDisk()
    await expect(persistence.mutate(() => { throw new Error('change boom') }, sig)).rejects.toThrow('change boom')
    await assertDeferredAndRecoverable()

    // 2. setCautious: aborted signal never marks stale preferences clean
    await resetPrefsCache()
    bumpPrefsOnDisk()
    const cautiousCtrl = new AbortController()
    cautiousCtrl.abort(new DOMException('aborted', 'AbortError'))
    await expect(store.setCautious(true, cautiousCtrl.signal)).rejects.toThrow()
    await assertDeferredAndRecoverable()

    // 3. settleExpirations: verifyScope throws on in-lock recheck
    await resetPrefsCache()
    bumpPrefsOnDisk()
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
    bumpPrefsOnDisk()
    await expect(persistence.commitLegacyUsageWrite(() => {
      throw new Error('select boom')
    }, sig)).rejects.toThrow('select boom')
    await assertDeferredAndRecoverable()

    // 5. runDualDocCommit (via store.forget with stale expected): prepare throws
    await resetPrefsCache()
    bumpPrefsOnDisk()
    await expect(store.forget(recFirst.id, sig, [{ ...recFirst, text: 'stale snapshot text' }])).rejects.toThrow()
    await assertDeferredAndRecoverable()

    // 6. mutateRecent: callback throws after newer memories & preferences appear in avenlo-core.sqlite
    await resetPrefsCache()
    bumpPrefsOnDisk()
    const deletedSeed = { ...makeBaseRecord({ id: memoryId('w5c-ext-del'), factId: memoryId('w5c-ext-del-f'), text: '外部删除验证词条' }), status: 'deleted' as const }
    const extraActive = makeBaseRecord({ id: memoryId('w5c-ext-new'), factId: memoryId('w5c-ext-new-f'), text: '外部新增词条丙' })
    const extDb = openCoreDb(dir)
    extDb.withImmediateTx((_db, prepare) => {
      upsertMemoryRecordInTx(prepare, deletedSeed)
      upsertMemoryRecordInTx(prepare, extraActive)
      bumpMemoryDocRevInTx(prepare)
    })
    await expect(store.appendRecent({
      text: '引用已删除记忆的近期要点',
      source: { sessionId: sid, seqs: [5], detail: 'recent', nature: 'reported' },
      sharing: 'session',
      memoryIds: [memoryId('w5c-ext-del')],
    }, sig, view)).rejects.toThrow()
    // After failed tx rolls back cleanly, syncIfStaleOnDisk brings both new record & preference into view.
    await assertDeferredAndRecoverable()
    expect(store.search('外部新增词条丙', undefined, 5, view).map(r => r.id)).toEqual([memoryId('w5c-ext-new')])
    closeCoreDb(dir)
  })

  it('blocks tombstone resurrection inside serialized mutate() under concurrent forget for both remember() and propose()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-tombstone-race-'))
    dirs.push(dir)
    const sig = new AbortController().signal
    const sid = SessionId('sess-tombstone-race')
    const view = { sessionId: sid }

    const store = await MemoryStore.open(dir)
    cleanups.push(() => { store.close(); closeCoreDb(dir) })

    const secretText = '用户的内部测试代号是 银河九号 严禁自动复活'
    const first = await store.remember({
      category: 'user_fact',
      text: secretText,
      source: { sessionId: sid, seqs: [1], detail: 'seed', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    expect(first.record).toBeDefined()
    const firstId = first.record!.id

    const persistence = Reflect.get(store, 'persistence') as StorePersistenceEngine
    const storeB = await MemoryStore.open(dir)
    cleanups.push(() => { storeB.close() })

    // Hold store.serialize while storeB commits forget(); then store's queued remember()/propose() run inside mutate()
    let releaseBlocker!: () => void
    const holdGate = new Promise<void>((resolveGate) => { releaseBlocker = resolveGate })
    const serializeFn = Reflect.get(persistence, 'serialize')
    const holdTask = serializeFn.call(persistence, async () => { await holdGate })

    // Neither remember() nor propose() sees the tombstone yet during pre-lock check!
    const racingRemember = store.remember({
      category: 'user_fact',
      text: secretText,
      source: { sessionId: sid, seqs: [2], detail: 'race-remember', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    const racingPropose = store.propose({
      category: 'user_fact',
      text: secretText,
      source: { sessionId: sid, seqs: [3], detail: 'race-propose', nature: 'reported' },
      scope: { kind: 'global' },
    }, sig, view)

    // Concurrent forget lands in avenlo-core.sqlite BEFORE store's mutate() callbacks execute
    await storeB.forget(firstId, sig)
    releaseBlocker()
    await holdTask

    await expect(racingRemember).rejects.toThrow(/墓碑/u)
    await expect(racingPropose).rejects.toThrow(/墓碑/u)
    expect(storeB.search('银河九号', undefined, 5, view)).toEqual([])
    await store.syncIfStaleOnDisk()
    expect(store.search('银河九号', undefined, 5, view)).toEqual([])
    expect((await store.sessionOverview(view, 'all', 0, 0, 0, 0)).pending).toEqual([])

    // Explicit owner-ui write remains allowed
    const ownerRewrite = await store.remember({
      category: 'user_fact',
      text: secretText,
      source: { kind: 'owner-ui', operationId: 'op-owner-readd', detail: 'owner-readd', nature: 'reported' },
      scope: { kind: 'global' },
    }, view, sig)
    expect(ownerRewrite.state).toBe('active')
  })

  it('bumps usageOverlayRev on belief updates/disk sync and preserves unflushed dirtyUtilityDeltas across reconcileFromDisk and flush', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'avenlo-usage-overlay-rev-'))
    dirs.push(dir)
    const db = new MemoryRuntimeDb(dir)
    cleanups.push(() => { db.close() })
    const tracker = new MemoryUsageTracker()
    const rec = makeBaseRecord({ id: memoryId('mem-overlay-1'), factId: memoryId('mem-overlay-1') })
    const doc = makeDoc([rec])
    db.syncRecords(doc.records, 1)

    // 1) recordBeliefUpdate MUST bump overlayRevision
    const rev0 = tracker.overlayRevision
    tracker.recordBeliefUpdate(rec.id, 'support', { weight: 1.5 })
    expect(tracker.overlayRevision).toBeGreaterThan(rev0)

    // 2) Disk belief sync via reconcileFromDisk MUST also bump overlayRevision
    const freshTracker = new MemoryUsageTracker()
    db.upsertBeliefStatesBatch([{ cardId: rec.id, belief: tracker.effectiveBeliefOf(rec)! }])
    const revBeforeSync = freshTracker.overlayRevision
    freshTracker.reconcileFromDisk(db, doc)
    expect(freshTracker.overlayRevision).toBeGreaterThan(revBeforeSync)
    expect(freshTracker.effectiveBeliefOf(rec)).toBeDefined()

    // 3) Unflushed dirtyUtilityDeltas MUST NOT be clobbered by reconcileFromDisk or prepareDirtyUsageFlush
    db.recordRetrievalStats([{ id: rec.id, baseUseCount: 1 }], '2026-12-18T12:05:00.000Z')
    db.updateRetrievalUtility([rec.id], 0.5, -5.0)
    const dirtyTracker = new MemoryUsageTracker()
    dirtyTracker.hydrateFromRuntimeDb(db)
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(0.5)

    const failingDb = {
      setMetaValue: () => false,
      getPersistenceFailureCount: () => 0,
      updateRetrievalUtility: () => 'error' as const,
      upsertBeliefStatesBatch: () => false,
      loadRetrievalStats: (ids?: readonly MemoryId[]) => db.loadRetrievalStats(ids),
    } as never
    dirtyTracker.recordRetrievalFeedback(failingDb, { kind: 'causal_verified_pass', recordIds: [rec.id] })
    // 0.5 (disk) + 0.8 (unflushed delta) = 1.3
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(1.3)

    // reconcileFromDisk sees disk utilityScore=0.5, MUST preserve unflushed +0.8 -> 1.3
    dirtyTracker.reconcileFromDisk(db, doc)
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(1.3)

    // Even if disk advanced independently by +0.5 (to 1.0), reconcileFromDisk merges 1.0 + 0.8 = 1.8
    db.updateRetrievalUtility([rec.id], 0.5, -5.0)
    dirtyTracker.reconcileFromDisk(db, doc)
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(1.8)

    // prepareDirtyUsageFlush while updateRetrievalUtility STILL fails also preserves pending delta
    dirtyTracker.recordDerivedUsage(db, [rec], '2026-12-18T12:10:00.000Z')
    dirtyTracker.prepareDirtyUsageFlush(doc, failingDb)
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(1.8)

    // Once real SQLite succeeds during flush, delta flushes cleanly and matches disk (1.0 + 0.8 = 1.8)
    dirtyTracker.prepareDirtyUsageFlush(doc, db)
    expect(dirtyTracker.utilityScoreOf(rec.id)).toBe(1.8)
    expect(db.loadRetrievalStats([rec.id]).get(rec.id)?.utilityScore).toBe(1.8)
  })
})
