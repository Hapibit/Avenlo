import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { closeStoreBudgetLedger } from '../src/budget-ledger.ts'
import { closeCoreDb } from '../src/core-db.ts'
import { memoryId, type MemoryDocument } from '../src/durable.ts'
import * as memory from '../src/index.ts'
import { getOwnerMemoryUi } from './memory-test-helpers.ts'
import { selectBalancedPetDigestItems } from '../src/owner-global-recall.ts'
import { buildPetDigestSnapshot } from '../src/store-context.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryPetDigestItem, MemoryRecord } from '../src/types.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(async () => {
    closeStoreBudgetLedger(dir)
    closeStoreBudgetLedger(join(dir, 'avenlo', 'avenlo-core.sqlite'))
    closeCoreDb(join(dir, 'avenlo', 'avenlo-core.sqlite'))
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep + prefix)) {
      throw new Error('unexpected cleanup path')
    }
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function makeQqBridgedPayload(id: string, text: string, nowIso: string, overrides?: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: memoryId(id),
    factId: memoryId(id),
    category: 'shared_experience',
    text,
    source: {
      kind: 'owner-ui',
      operationId: `qq-owner-dm:${id}`,
      detail: 'Verified owner_main QQ conversation memory',
      nature: 'reported',
    },
    scope: { kind: 'global' },
    createdAt: nowIso,
    lastUsedAt: nowIso,
    useCount: 1,
    status: 'active',
    approvedBy: 'avenlo-qq-owner-bridge',
    domain: 'daily',
    kind: 'life',
    trustTier: 'T1_CONFIRMED',
    tier: 'short_term',
    tags: ['qq_owner_dm'],
    validFrom: nowIso,
    ...overrides,
  }
}

function insertMemoryRowDirect(db: DatabaseSync, row: MemoryRecord): number {
  const updatedAt = row.lastUsedAt || row.createdAt
  db.prepare(`
    INSERT INTO memories (
      id, status, category, kind, scope_kind, scope_id, text, serial_no, valid_from, valid_to, updated_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      text = excluded.text,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `).run(
    row.id,
    row.status,
    row.category,
    row.kind ?? 'life',
    row.scope.kind,
    row.scope.kind === 'workspace'
      ? String(row.scope.workspaceId)
      : row.scope.kind === 'session'
        ? String(row.scope.sessionId)
        : null,
    row.text,
    row.validFrom ?? null,
    updatedAt,
    JSON.stringify(row),
  )
  const metaRow = db.prepare("SELECT value FROM memory_meta WHERE key = 'doc_rev'").get() as { value?: string } | undefined
  const nextRev = (typeof metaRow?.value === 'string' && Number.isSafeInteger(Number(metaRow.value)) ? Number(metaRow.value) : 0) + 1
  db.prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('doc_rev', ?)").run(String(nextRev))
  return nextRev
}

async function mountMemoryPluginHarness(prefix: string) {
  const home = await makeTempDir(prefix)
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  let disposed = false
  cleanups.push(async () => {
    if (!disposed) {
      disposed = true
      await ctx.fiber.dispose()
    }
  })
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  await ctx.plugin(TokenMeter)
  await ctx.plugin(UserQuestions)
  await ctx.plugin(memory)
  const loop = await mountAgentLoopTestHarness(ctx)
  const sid = SessionId('qq-sync-root')
  const agent = await loop.create(sid, { provider: 'mock', model: 'mock' })
  const ui = getOwnerMemoryUi(ctx)
  if (ui === undefined) throw new Error('missing avenloMemoryUi')
  return {
    home,
    ctx,
    agent,
    sid,
    ui,
    dispose: async () => {
      if (!disposed) {
        disposed = true
        await ctx.fiber.dispose()
      }
    },
  }
}

describe('QQ SQLite sync, cross-process read-only reload, recallOwnerGlobal, and balanced pet digest', () => {
  it('reloads RAM immediately on direct SQLite INSERT + doc_rev bump + notifyDomainChanged, fires digest subscribers once, and emits avenlo/memory-updated & avenlo/memory-changed without self-recursion', async () => {
    const { ctx, agent, ui } = await mountMemoryPluginHarness('avenlo-qq-domain-sync-')
    const sig = new AbortController().signal
    const notifications: (readonly MemoryPetDigestItem[])[] = []
    const updatedEvents: Array<{ readonly kind: string }> = []
    const changedEvents: Array<{ readonly kind: string; readonly affectedIds?: readonly string[] }> = []
    const unsub = ctx.avenloMemoryDigest.subscribe((items) => { notifications.push(items) })
    let reentrantTriggered = false
    const offUpdated = ctx.on('avenlo/memory-updated', (detail) => {
      updatedEvents.push(detail)
      if (!reentrantTriggered) {
        reentrantTriggered = true
        ctx.avenloCoreDb.notifyDomainChanged('memory', { source: 'reentrant-listener' })
      }
    }, { global: true })
    const offChanged = ctx.on('avenlo/memory-changed', (detail) => {
      changedEvents.push(detail)
    }, { global: true })

    // Own write initializes SQLite tables and notifies subscribers & memory-updated exactly once (no self-trigger loop)
    const own = await ui.remember(agent, '周末早晨习惯手冲埃塞俄比亚耶加雪菲咖啡', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in own || own.record === undefined) throw new Error('expected active own memory')
    expect(notifications).toHaveLength(1)
    expect(updatedEvents).toEqual([{ kind: 'remember' }])
    expect(changedEvents).toEqual([])

    // External same-process QQ bridge write directly into SQLite memories + doc_rev bump + notifyDomainChanged('memory')
    const nowIso = new Date().toISOString()
    const qqRow = makeQqBridgedPayload('qq-owner:e1:101', '主人昨晚在QQ说约定周六去植物园拍樱花', nowIso)
    ctx.avenloCoreDb.withImmediateTx((db) => {
      insertMemoryRowDirect(db, qqRow)
    })
    ctx.avenloCoreDb.notifyDomainChanged('memory', { source: 'avenlo-qq' })

    // Subscriber & avenlo/memory-updated fired immediately without restart or manual syncIfStaleOnDisk
    expect(notifications).toHaveLength(2)
    expect(notifications[1]?.some(item => item.id === qqRow.id)).toBe(true)
    expect(updatedEvents).toEqual([{ kind: 'remember' }, { kind: 'remember' }])
    expect(changedEvents).toEqual([])

    // getPetDigest and recallOwnerGlobal both reflect the QQ row immediately
    const digest = ctx.avenloMemoryDigest.getPetDigest(Date.now(), { maxItems: 6 })
    expect(digest.some(item => item.id === qqRow.id && item.text.includes('植物园拍樱花'))).toBe(true)
    const recalled = ctx.avenloMemoryDigest.recallOwnerGlobal?.('植物园樱花', 6) ?? []
    expect(recalled.some(item => item.id === qqRow.id && item.text.includes('植物园拍樱花'))).toBe(true)

    // Invalidating the bridged QQ row externally + notifyDomainChanged (with NO detail, matching real deleteQqMemory)
    // removes it immediately and emits avenlo/memory-changed with exact affectedIds for live voice & companion listeners
    const invalidatedRow: MemoryRecord = { ...qqRow, status: 'invalidated', validTo: new Date().toISOString() }
    ctx.avenloCoreDb.withImmediateTx((db) => {
      insertMemoryRowDirect(db, invalidatedRow)
    })
    ctx.avenloCoreDb.notifyDomainChanged('memory')

    expect(notifications).toHaveLength(3)
    expect(changedEvents).toEqual([{ kind: 'forget', affectedIds: [qqRow.id] }])
    expect(updatedEvents).toHaveLength(2)
    expect(ctx.avenloMemoryDigest.getPetDigest(Date.now(), { maxItems: 6 }).some(item => item.id === qqRow.id)).toBe(false)
    expect((ctx.avenloMemoryDigest.recallOwnerGlobal?.('植物园樱花', 6) ?? []).some(item => item.id === qqRow.id)).toBe(false)

    // Explicit deletion/rebind detail still emits avenlo/memory-changed even if disk was already synced earlier
    ctx.avenloCoreDb.notifyDomainChanged('memory', {
      kind: 'forget',
      source: 'avenlo-qq-rebind',
      affectedIds: ['qq-owner:e1:999'],
    })
    expect(changedEvents).toEqual([
      { kind: 'forget', affectedIds: [qqRow.id] },
      { kind: 'forget', affectedIds: ['qq-owner:e1:999'] },
    ])

    offUpdated()
    offChanged()
    unsub()
  })

  it('reflects cross-process SQLite INSERT + doc_rev bump without notifyDomainChanged on next getPetDigest and recallOwnerGlobal', async () => {
    const { ctx, agent, ui } = await mountMemoryPluginHarness('avenlo-qq-xproc-sync-')
    const sig = new AbortController().signal

    const seed = await ui.remember(agent, '傍晚经常去海滨绿道慢跑半小时', 'user_fact', 'global', undefined, sig)
    if ('cancelled' in seed || seed.record === undefined) throw new Error('expected active seed')

    // Prime digest cache and confirm O(1) cache reuse when disk has not changed
    const t0 = Date.now()
    const cachedFirst = ctx.avenloMemoryDigest.getPetDigest(t0, { maxItems: 6 })
    const cachedSecond = ctx.avenloMemoryDigest.getPetDigest(t0 + 200, { maxItems: 6 })
    expect(cachedSecond).toBe(cachedFirst)

    // Simulate another process writing directly via a separate DatabaseSync handle WITHOUT calling notifyDomainChanged
    const xprocRow1 = makeQqBridgedPayload(
      'qq-owner:e1:201',
      '约定明天下午一起复盘摄影后期调色预设',
      new Date(t0 - 1_000).toISOString(),
    )
    const extDb1 = new DatabaseSync(ctx.avenloCoreDb.dbPath, { timeout: 5000 })
    try {
      extDb1.exec('BEGIN IMMEDIATE')
      insertMemoryRowDirect(extDb1, xprocRow1)
      extDb1.exec('COMMIT')
    } finally {
      extDb1.close()
    }

    const digestAfterXproc = ctx.avenloMemoryDigest.getPetDigest(Date.now(), { maxItems: 6 })
    expect(digestAfterXproc.some(item => item.id === xprocRow1.id && item.text.includes('摄影后期调色预设'))).toBe(true)

    // Second cross-process write verified directly via recallOwnerGlobal without calling getPetDigest first
    const xprocRow2 = makeQqBridgedPayload(
      'qq-owner:e1:202',
      '主人最近在收藏京都抹茶陶瓷茶具',
      new Date(Date.now() - 500).toISOString(),
    )
    const extDb2 = new DatabaseSync(ctx.avenloCoreDb.dbPath, { timeout: 5000 })
    try {
      extDb2.exec('BEGIN IMMEDIATE')
      insertMemoryRowDirect(extDb2, xprocRow2)
      extDb2.exec('COMMIT')
    } finally {
      extDb2.close()
    }

    const recalledAfterXproc = ctx.avenloMemoryDigest.recallOwnerGlobal?.('京都抹茶陶瓷茶具', 6) ?? []
    expect(recalledAfterXproc.some(item => item.id === xprocRow2.id && item.text.includes('京都抹茶陶瓷茶具'))).toBe(true)
  })

  it('recalls global BM25/priority memories via recallOwnerGlobal while strictly excluding workspace, session, ai_background, and fictional records', async () => {
    const { ctx, sid, dispose } = await mountMemoryPluginHarness('avenlo-owner-global-recall-')
    const wsId = WorkspaceId('ws-secret-project')

    // Use a second store bound to the exact same avenlo-core.sqlite to seed workspace/session/ai_background/fictional/global rows
    const seeder = await MemoryStore.open(ctx.avenloCoreDb.dbPath)
    cleanups.push(async () => { seeder.close() })
    const wsView = { sessionId: sid, workspaceId: wsId }

    const globalTarget = await seeder.remember({
      category: 'user_fact',
      text: '主人最喜欢的甜品是宇治抹茶千层蛋糕配冷萃茶',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: '原话', nature: 'reported' },
    }, wsView)
    const globalSecondary = await seeder.remember({
      category: 'shared_experience',
      text: '上次周末一起逛了独立书店并买了建筑画册',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: '共同经历', nature: 'observed' },
    }, wsView)
    const workspaceSecret = await seeder.remember({
      category: 'user_fact',
      text: '当前工作区机密代号是宇治抹茶千层蛋糕发布流水线',
      domain: 'project',
      kind: 'decision',
      scope: { kind: 'workspace', workspaceId: wsId },
      source: { sessionId: sid, seqs: [3], detail: '项目设定', nature: 'reported' },
    }, wsView)
    const sessionPrivate = await seeder.remember({
      category: 'user_fact',
      text: '仅本会话临时测试宇治抹茶千层蛋糕接口参数',
      scope: { kind: 'session', sessionId: sid },
      source: { sessionId: sid, seqs: [4], detail: '临时', nature: 'reported' },
    }, wsView)
    const aiBg = await seeder.remember({
      category: 'ai_background',
      text: '角色背景设定：助手擅长制作宇治抹茶千层蛋糕',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [5], detail: '人设', nature: 'reported' },
    }, wsView)
    const fictional = await seeder.remember({
      category: 'user_fact',
      text: '虚构故事里的宇治抹茶千层蛋糕城堡设定',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [6], detail: '小说', nature: 'fictional' },
    }, wsView)
    expect(globalTarget.record?.id).toBeDefined()
    expect(globalSecondary.record?.id).toBeDefined()
    expect(workspaceSecret.record?.id).toBeDefined()
    expect(sessionPrivate.record?.id).toBeDefined()
    expect(aiBg.record?.id).toBeDefined()
    expect(fictional.record?.id).toBeDefined()

    // Ensure seeder wrote into SQLite and let plugin's recallOwnerGlobal pick it up via syncIfStaleOnDiskSyncReadOnly
    const hits = ctx.avenloMemoryDigest.recallOwnerGlobal?.('宇治抹茶千层蛋糕', 6) ?? []
    expect(hits.length).toBe(2)
    expect(hits[0]).toEqual({
      id: String(globalTarget.record?.id),
      category: 'user_fact',
      text: '主人最喜欢的甜品是宇治抹茶千层蛋糕配冷萃茶',
    })
    expect(hits[1]?.id).toBe(String(globalSecondary.record?.id))
    // Strict exclusion checks
    const forbiddenIds = new Set([
      String(workspaceSecret.record?.id),
      String(sessionPrivate.record?.id),
      String(aiBg.record?.id),
      String(fictional.record?.id),
    ])
    for (const hit of hits) {
      expect(forbiddenIds.has(hit.id)).toBe(false)
      expect(hit.category).not.toBe('ai_background')
    }

    // Empty query falls back to priority-ordered eligible global memories and clamps limit cleanly
    const emptyQueryHits = ctx.avenloMemoryDigest.recallOwnerGlobal?.('   ', 0) ?? []
    expect(emptyQueryHits).toHaveLength(1)
    expect(forbiddenIds.has(emptyQueryHits[0]?.id ?? '')).toBe(false)

    // Default limit (6) and large limit (99 -> clamped to 20) never throw store.search 1–20 error
    expect(() => ctx.avenloMemoryDigest.recallOwnerGlobal?.('宇治抹茶千层蛋糕')).not.toThrow()
    expect(() => ctx.avenloMemoryDigest.recallOwnerGlobal?.('宇治抹茶千层蛋糕', 99)).not.toThrow()

    // Disposed plugin returns [] safely
    const digestService = ctx.avenloMemoryDigest
    await dispose()
    expect(digestService.recallOwnerGlobal?.('宇治抹茶千层蛋糕', 6)).toEqual([])
  })

  it('caps QQ-bridged entries in buildPetDigestSnapshot when Honeycomb desktop rows exist and fills all slots when only QQ rows exist', () => {
    const now = Date.parse('2026-06-15T12:00:00.000Z')
    const emptyDoc: MemoryDocument = { format: 2, drafts: [], records: [], approvals: [], evolutions: [], cautious: false }

    // 6 high-score QQ-bridged records (high useCount + promise keyword + pinned + freshest timestamps)
    const qqRecords: MemoryRecord[] = Array.from({ length: 6 }, (_, idx) => {
      const ts = new Date(now - idx * 60_000).toISOString()
      const isTaggedOnly = idx === 5
      return makeQqBridgedPayload(
        isTaggedOnly ? `mem-tagged-qq-${String(idx)}` : `qq-owner:e1:${String(idx + 1)}`,
        `约定周末一起完成QQ私聊待办事项编号${String(idx + 1)}`,
        ts,
        isTaggedOnly
          ? { useCount: 20 - idx, tags: ['qq_owner_dm'] }
          : { useCount: 20 - idx, tags: [] },
      )
    })

    // 5 Honeycomb desktop global records (older timestamps & lower useCount so raw score is lower than every QQ row)
    const honeycombRecords: MemoryRecord[] = Array.from({ length: 5 }, (_, idx) => {
      const ts = new Date(now - (2 + idx * 0.5) * 86_400_000).toISOString()
      const id = memoryId(`honeycomb-desktop-${String(idx + 1)}`)
      return {
        id,
        factId: id,
        category: 'user_fact',
        text: `桌面长期习惯记录编号${String(idx + 1)}：晚饭后散步并听播客`,
        source: { sessionId: SessionId('desktop-root'), seqs: [idx + 1], detail: '桌面对话', nature: 'reported' },
        scope: { kind: 'global' },
        createdAt: ts,
        lastUsedAt: ts,
        useCount: 1,
        status: 'active',
        approvedBy: 'direct',
        domain: 'daily',
        kind: 'profile',
      }
    })

    const preferences = qqRecords.map(r => ({
      factId: r.factId,
      pinned: true,
      importance: 100,
      updatedAt: r.createdAt,
    }))

    // Case 0: Default maxItems = 3 allows up to 2 high-score QQ items while reserving 1 slot for Honeycomb desktop
    const defaultBalanced = buildPetDigestSnapshot({
      approvedRecords: [...qqRecords, ...honeycombRecords],
      memories: emptyDoc,
      preferences,
      now,
      options: { maxItems: 3, windowDays: 7 },
    })
    expect(defaultBalanced.items).toHaveLength(3)
    const qqIds = new Set(qqRecords.map(r => r.id))
    const honeycombIds = new Set(honeycombRecords.map(r => r.id))
    expect(defaultBalanced.items.filter(item => qqIds.has(memoryId(item.id)))).toHaveLength(2)
    expect(defaultBalanced.items.filter(item => honeycombIds.has(memoryId(item.id)))).toHaveLength(1)

    // Case 1: 6 high-score QQ + 5 Honeycomb with maxItems = 6 -> QQ capped at <= 4, Honeycomb gets >= 2
    const balanced = buildPetDigestSnapshot({
      approvedRecords: [...qqRecords, ...honeycombRecords],
      memories: emptyDoc,
      preferences,
      now,
      options: { maxItems: 6, windowDays: 7 },
    })
    expect(balanced.items).toHaveLength(6)
    const balancedQqCount = balanced.items.filter(item => qqIds.has(memoryId(item.id))).length
    const balancedHoneycombCount = balanced.items.filter(item => honeycombIds.has(memoryId(item.id))).length
    expect(balancedQqCount).toBeLessThanOrEqual(4)
    expect(balancedHoneycombCount).toBeGreaterThanOrEqual(2)

    // Case 2: 6 QQ + only 1 Honeycomb with maxItems = 6 -> preserves the Honeycomb row and backfills 5 QQ rows
    const partialBackfill = buildPetDigestSnapshot({
      approvedRecords: [...qqRecords, ...honeycombRecords.slice(0, 1)],
      memories: emptyDoc,
      preferences,
      now,
      options: { maxItems: 6, windowDays: 7 },
    })
    expect(partialBackfill.items).toHaveLength(6)
    expect(partialBackfill.items.filter(item => honeycombIds.has(memoryId(item.id)))).toHaveLength(1)
    expect(partialBackfill.items.filter(item => qqIds.has(memoryId(item.id)))).toHaveLength(5)

    // Case 3: ONLY 6 QQ rows exist -> fills all 6 slots up to maxItems
    const qqOnly = buildPetDigestSnapshot({
      approvedRecords: qqRecords,
      memories: emptyDoc,
      preferences,
      now,
      options: { maxItems: 6, windowDays: 7 },
    })
    expect(qqOnly.items).toHaveLength(6)
    expect(qqOnly.items.every(item => qqIds.has(memoryId(item.id)))).toBe(true)

    // Case 4: Score ordering strictly preserved across interleaved candidates even when QQ backfill occurs
    const ts = new Date(now).toISOString()
    const mk = (id: string, score: number, isQqBridged: boolean) => ({
      item: { id, kind: 'habit' as const, category: 'user_fact' as const, text: id, summary: id, updatedAt: ts },
      score,
      isQqBridged,
    })
    const ordered = selectBalancedPetDigestItems(
      [mk('qq-1', 10, true), mk('h-1', 9, false), mk('qq-2', 8, true), mk('qq-3', 7, true), mk('qq-4', 6, true), mk('h-2', 4, false)],
      6,
    )
    expect(ordered.map(item => item.id)).toEqual(['qq-1', 'h-1', 'qq-2', 'qq-3', 'qq-4', 'h-2'])
  })

  it('syncs QQ bridge tables atomically on desktop forget, correct (change & correct intent), chained correct, merge, derived casualty, and scope downgrade', async () => {
    const dir = await makeTempDir('avenlo-desktop-qq-bridge-sync-')
    const store = await MemoryStore.open(dir)
    cleanups.push(async () => { store.close() })
    const coreDb = store.getCoreDb()
    const sid = SessionId('desktop-bridge-root')
    const view = { sessionId: sid }
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()

    // Create QQ bridge tables matching packages/avenlo/qq/src/memory-lens.ts
    coreDb.withImmediateTx((db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS qq_scoped_memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope_key TEXT NOT NULL,
          origin_trust TEXT NOT NULL,
          origin_surface TEXT NOT NULL,
          origin_sender_id TEXT NOT NULL,
          content TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          created_at_ms INTEGER NOT NULL,
          owner_qq_id TEXT NOT NULL DEFAULT '',
          owner_epoch INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS qq_core_memory_bridge (
          qq_memory_id INTEGER PRIMARY KEY,
          core_memory_id TEXT NOT NULL UNIQUE,
          owner_qq_id TEXT NOT NULL,
          owner_epoch INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS qq_persona_evidence_links (
          memory_id INTEGER NOT NULL,
          insight_key TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (memory_id, insight_key)
        );
      `)
    })

    const seedBridged = (qqId: number, coreId: string, text: string, extra?: Partial<MemoryRecord>) => {
      const rec = makeQqBridgedPayload(coreId, text, nowIso, extra)
      coreDb.withImmediateTx((db) => {
        db.prepare(`
          INSERT INTO qq_scoped_memories (id, scope_key, origin_trust, origin_surface, origin_sender_id, content, tags_json, created_at_ms, owner_qq_id, owner_epoch)
          VALUES (?, 'owner_main', 'owner_trusted', 'qq_dm', '10086', ?, '[]', ?, '10086', 1)
        `).run(qqId, text, nowMs)
        db.prepare(`
          INSERT INTO qq_core_memory_bridge (qq_memory_id, core_memory_id, owner_qq_id, owner_epoch, created_at_ms)
          VALUES (?, ?, '10086', 1, ?)
        `).run(qqId, coreId, nowMs)
        db.prepare(`
          INSERT INTO qq_persona_evidence_links (memory_id, insight_key, created_at_ms)
          VALUES (?, ?, ?)
        `).run(qqId, `insight-${String(qqId)}`, nowMs)
        insertMemoryRowDirect(db, rec)
      })
      return rec
    }

    // 1) Desktop forget removes qq_scoped_memories + qq_core_memory_bridge + qq_persona_evidence_links
    const forgetTarget = seedBridged(10, 'qq-owner:e1:10', '主人昨天说不再喝含糖碳酸饮料')
    await store.syncIfStaleOnDisk({ readOnly: true })
    await store.forget(forgetTarget.id)
    coreDb.withRead((_db, prepare) => {
      expect(prepare('SELECT * FROM qq_scoped_memories WHERE id = 10').get()).toBeUndefined()
      expect(prepare('SELECT * FROM qq_core_memory_bridge WHERE qq_memory_id = 10').get()).toBeUndefined()
      expect(prepare('SELECT * FROM qq_persona_evidence_links WHERE memory_id = 10').get()).toBeUndefined()
    }, undefined)

    // 2) Desktop correct (superseded) updates qq_scoped_memories.content and repoints qq_core_memory_bridge.core_memory_id
    const correctTarget = seedBridged(20, 'qq-owner:e1:20', '主人讨厌吃香菜')
    await store.syncIfStaleOnDisk({ readOnly: true })
    const corrected1 = await store.correct({
      category: 'shared_experience',
      text: '其实主人现在特别喜欢吃香菜',
      scope: { kind: 'global' },
      replaces: correctTarget.id,
      source: { sessionId: sid, seqs: [2], detail: '用户更正', nature: 'reported' },
    }, view)
    const repId1 = corrected1.record?.id
    if (repId1 === undefined) throw new Error('expected replacement record 1')
    coreDb.withRead((_db, prepare) => {
      const scoped = prepare('SELECT content FROM qq_scoped_memories WHERE id = 20').get() as { content?: string } | undefined
      const bridge = prepare('SELECT core_memory_id FROM qq_core_memory_bridge WHERE qq_memory_id = 20').get() as { core_memory_id?: string } | undefined
      expect(scoped?.content).toBe('其实主人现在特别喜欢吃香菜')
      expect(bridge?.core_memory_id).toBe(repId1)
    }, undefined)

    // Chained 2nd correction (with evolutionIntent: 'correct' -> invalidated) updates again, then owner forget deletes row 20
    const corrected2 = await store.correct({
      category: 'shared_experience',
      text: '主人只吃清炒香菜配牛肉面',
      scope: { kind: 'global' },
      replaces: repId1,
      evolutionIntent: 'correct',
      source: { sessionId: sid, seqs: [3], detail: '二次纠错', nature: 'reported' },
    }, view)
    const repId2 = corrected2.record?.id
    if (repId2 === undefined) throw new Error('expected replacement record 2')
    coreDb.withRead((_db, prepare) => {
      const scoped = prepare('SELECT content FROM qq_scoped_memories WHERE id = 20').get() as { content?: string } | undefined
      const bridge = prepare('SELECT core_memory_id FROM qq_core_memory_bridge WHERE qq_memory_id = 20').get() as { core_memory_id?: string } | undefined
      expect(scoped?.content).toBe('主人只吃清炒香菜配牛肉面')
      expect(bridge?.core_memory_id).toBe(repId2)
    }, undefined)

    const ownerForgetSig = new AbortController().signal
    const forgetPlan = store.prepareOwner({ kind: 'forget', ids: [repId2] }, ownerForgetSig)
    await store.commitOwner(forgetPlan.id, ownerForgetSig)
    coreDb.withRead((_db, prepare) => {
      expect(prepare('SELECT * FROM qq_scoped_memories WHERE id = 20').get()).toBeUndefined()
      expect(prepare('SELECT * FROM qq_core_memory_bridge WHERE qq_memory_id = 20').get()).toBeUndefined()
    }, undefined)

    // 3) Merge two QQ bridged rows into one without UNIQUE constraint violation
    const mergeA = seedBridged(30, 'qq-owner:e1:30', '主人周末喜欢爬山看日出')
    const mergeB = seedBridged(31, 'qq-owner:e1:31', '主人周末也喜欢带胶片相机徒步')
    await store.syncIfStaleOnDisk({ readOnly: true })
    const merged = await store.remember({
      category: 'shared_experience',
      text: '主人周末喜欢带胶片相机爬山徒步看日出',
      scope: { kind: 'global' },
      merge: [mergeA.id, mergeB.id],
      source: { sessionId: sid, seqs: [4], detail: '合并', nature: 'reported' },
    }, view)
    const mergedId = merged.record?.id
    if (mergedId === undefined) throw new Error('expected merged record')
    coreDb.withRead((_db, prepare) => {
      const rows = prepare('SELECT id, content FROM qq_scoped_memories WHERE id IN (30, 31) ORDER BY id ASC').all() as Array<{ id: number; content: string }>
      const bridges = prepare('SELECT qq_memory_id, core_memory_id FROM qq_core_memory_bridge WHERE qq_memory_id IN (30, 31)').all() as Array<{ qq_memory_id: number; core_memory_id: string }>
      expect(rows).toHaveLength(1)
      expect(rows[0]?.content).toBe('主人周末喜欢带胶片相机爬山徒步看日出')
      expect(bridges).toHaveLength(1)
      expect(bridges[0]?.core_memory_id).toBe(mergedId)
    }, undefined)

    // 4) Derived child casualty invalidated by parent correction is DELETED (not overwritten with parent text)
    const parentWritten = await store.remember({
      category: 'user_fact',
      text: '主人目前居住在杭州西湖区',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [5], detail: '原话', nature: 'reported' },
    }, view)
    const parentId = parentWritten.record?.id
    if (parentId === undefined) throw new Error('expected parent record')
    seedBridged(40, 'qq-owner:e1:40', '周末常去西湖边散步', { derivedFrom: [parentId] })
    await store.syncIfStaleOnDisk({ readOnly: true })
    await store.correct({
      category: 'user_fact',
      text: '主人已经搬家到成都高新区',
      scope: { kind: 'global' },
      replaces: parentId,
      source: { sessionId: sid, seqs: [6], detail: '搬家更正', nature: 'reported' },
    }, view)
    coreDb.withRead((_db, prepare) => {
      expect(prepare('SELECT * FROM qq_scoped_memories WHERE id = 40').get()).toBeUndefined()
      expect(prepare('SELECT * FROM qq_core_memory_bridge WHERE qq_memory_id = 40').get()).toBeUndefined()
    }, undefined)

    // 5) Scope downgrade (global -> session) removes bridged row from QQ owner_main
    const downgradeTarget = seedBridged(50, 'qq-owner:e1:50', '仅限当前桌面会话的临时备注')
    await store.syncIfStaleOnDisk({ readOnly: true })
    const downgradeSig = new AbortController().signal
    const downgradePlan = store.prepareOwner(
      { kind: 'changeScope', id: downgradeTarget.id, scope: { kind: 'session', sessionId: sid } },
      downgradeSig,
      () => false,
    )
    await store.commitOwner(downgradePlan.id, downgradeSig)
    coreDb.withRead((_db, prepare) => {
      expect(prepare('SELECT * FROM qq_scoped_memories WHERE id = 50').get()).toBeUndefined()
      expect(prepare('SELECT * FROM qq_core_memory_bridge WHERE qq_memory_id = 50').get()).toBeUndefined()
    }, undefined)
  })

  it('prevents QQ-bridged memories from starving desktop memories in recallOwnerGlobal when excludeQqBridged/excludeIds is set and classifies qq_owner_dm as conversation in overview', async () => {
    const { ctx, sid } = await mountMemoryPluginHarness('avenlo-owner-recall-exclude-')
    const seeder = await MemoryStore.open(ctx.avenloCoreDb.dbPath)
    cleanups.push(async () => { seeder.close() })
    const view = { sessionId: sid }

    const desktopCoffee = await seeder.remember({
      category: 'user_fact',
      text: '电脑端长期记录：主人偏爱耶加雪菲手冲咖啡不加糖',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [1], detail: '桌面对话', nature: 'reported' },
    }, view)
    const desktopBook = await seeder.remember({
      category: 'user_fact',
      text: '电脑端长期记录：主人喜欢阅读建筑与城市规划书籍',
      scope: { kind: 'global' },
      source: { sessionId: sid, seqs: [2], detail: '桌面对话', nature: 'reported' },
    }, view)
    const manualSig = new AbortController().signal
    const manualPlan = seeder.prepareOwner({
      kind: 'remember',
      category: 'user_fact',
      text: '用户在记忆本手动添加的全局条目',
      scope: { kind: 'global' },
    }, manualSig)
    const manualWritten = await seeder.commitOwner(manualPlan.id, manualSig)
    const manualId = manualWritten.write?.record?.id
    const desktopCoffeeId = desktopCoffee.record?.id
    const desktopBookId = desktopBook.record?.id
    if (!desktopCoffeeId || !desktopBookId || !manualId) throw new Error('expected seeded desktop memories')

    // Make desktop memories 2 minutes older than the 25 live QQ-bridged memories (all validFrom <= now)
    // so the 25 QQ rows genuinely saturate both store.search(limit<=20) and top-24 priority when unfiltered.
    const oldDesktopIso = new Date(Date.now() - 120_000).toISOString()
    const baseMs = Date.now() - 26_000
    ctx.avenloCoreDb.withImmediateTx((db) => {
      for (const desktopId of [desktopCoffeeId, desktopBookId, manualId]) {
        const existing = db.prepare('SELECT payload_json FROM memories WHERE id = ?').get(desktopId) as { payload_json: string }
        const parsed = JSON.parse(existing.payload_json) as MemoryRecord
        insertMemoryRowDirect(db, { ...parsed, createdAt: oldDesktopIso, lastUsedAt: oldDesktopIso, validFrom: oldDesktopIso })
      }
      for (let i = 1; i <= 25; i += 1) {
        const ts = new Date(baseMs + i * 1_000).toISOString()
        insertMemoryRowDirect(db, makeQqBridgedPayload(`qq-owner:e1:${String(i)}`, `QQ私聊第${String(i)}条关于手冲咖啡的近况`, ts))
      }
    })

    // Unfiltered 2-arg call is indeed saturated by the 25 fresher QQ-bridged rows
    const unfiltered = ctx.avenloMemoryDigest.recallOwnerGlobal?.('手冲咖啡', 3) ?? []
    expect(unfiltered).toHaveLength(3)
    expect(unfiltered.every(item => item.id.startsWith('qq-owner:'))).toBe(true)

    // With excludeQqBridged: true, desktop memories are NEVER starved and the matching desktop coffee memory ranks first
    const desktopOnly = ctx.avenloMemoryDigest.recallOwnerGlobal?.('手冲咖啡', 3, { excludeQqBridged: true }) ?? []
    expect(desktopOnly).toHaveLength(3)
    expect(desktopOnly.every(item => !item.id.startsWith('qq-owner:'))).toBe(true)
    expect(desktopOnly[0]?.id).toBe(String(desktopCoffeeId))
    expect(desktopOnly.map(item => item.id)).toContain(String(desktopBookId))

    // With excludeIds, excluded IDs are filtered BEFORE truncating to limit
    const withoutCoffee = ctx.avenloMemoryDigest.recallOwnerGlobal?.('咖啡', 2, {
      excludeQqBridged: true,
      excludeIds: [String(desktopCoffeeId)],
    }) ?? []
    expect(withoutCoffee).toHaveLength(2)
    expect(withoutCoffee.some(item => item.id === String(desktopCoffeeId))).toBe(false)
    expect(withoutCoffee.every(item => !item.id.startsWith('qq-owner:'))).toBe(true)

    // Overview source filter classifies qq_owner_dm memories as 'conversation' rather than 'manual'
    await seeder.syncIfStaleOnDisk({ readOnly: true })
    const convOverview = seeder.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'conversation' })
    const manualOverview = seeder.ownerOverview('all', 0, 0, 0, 0, { text: '', source: 'manual' })
    expect(convOverview.approved.some(item => item.id.startsWith('qq-owner:'))).toBe(true)
    expect(convOverview.approved.some(item => item.id === manualId)).toBe(false)
    expect(manualOverview.approved.map(item => item.id)).toEqual([manualId])
  })

  it('completely isolates Skydive control sessions from memory_cues across user, tool, and ephemeral cue entrypoints', async () => {
    const { ctx, sid } = await mountMemoryPluginHarness('avenlo-skydive-cue-isolation-')
    const seeder = await MemoryStore.open(ctx.avenloCoreDb.dbPath)
    cleanups.push(async () => { seeder.close() })

    // 1) Ephemeral voice cue from a Skydive session is skipped
    const ephemSkipped = await ctx.avenloMemoryConsolidate.recordEphemeralCue?.({
      petId: 'voice',
      sessionId: 'avenlo-skydive-run-1',
      userText: '我最喜欢喝燕麦拿铁，明天提醒我继续看方案',
    })
    expect(ephemSkipped).toBeUndefined()

    // 2) Direct recordUserCue & recordToolCue for both Skydive prefixes are skipped
    expect(await seeder.recordUserCue(SessionId('avenlo-skydive-run-2'), 1, '我最讨厌香菜，记住以后不要放香菜')).toBeUndefined()
    expect(await seeder.recordUserCue(SessionId('avenlo-pet:voice:avenlo-skydive-run-3'), 1, '约定周末一起去爬山')).toBeUndefined()
    expect(await seeder.recordToolCue(SessionId('avenlo-skydive-run-2'), 2, 'avenlo_explain_create', { title: '不应落库的实验' })).toBeUndefined()
    await seeder.idle()

    // Verify memory_cues table has ZERO Skydive rows
    const skydiveCueCount = ctx.avenloCoreDb.withRead((_db, prepare) => {
      const hasTable = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_cues'").get()
      if (hasTable === undefined) return 0
      const row = prepare('SELECT COUNT(*) AS cnt FROM memory_cues').get() as { cnt?: number } | undefined
      return row?.cnt ?? 0
    }, 0)
    expect(skydiveCueCount).toBe(0)

    // 3) Normal root session cue still records normally
    const normalCue = await seeder.recordUserCue(sid, 1, '我最喜欢喝燕麦拿铁，明天提醒我继续看方案')
    expect(normalCue).toBeDefined()
    expect(normalCue?.sessionId).toBe(sid)
  })

  it('skips recording desktop memory_cues for bridged QQ owner turns (origin: avenlo-qq-owner) while keeping desktop user turns', async () => {
    class SimpleReplyAdapter extends LlmAdapter {
      override async *stream(_request: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '好的。' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const { ctx, agent } = await mountMemoryPluginHarness('avenlo-qq-origin-cue-skip-')
    ctx.llm.registerAdapter(['mock'], new SimpleReplyAdapter())

    const readCues = (): Array<{ readonly id: string; readonly payload_json: string }> => ctx.avenloCoreDb.withRead((_db, prepare) => {
      const hasTable = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_cues'").get()
      if (hasTable === undefined) return []
      return prepare('SELECT id, payload_json FROM memory_cues ORDER BY rowid ASC').all() as Array<{ id: string; payload_json: string }>
    }, [])

    // 1. Bridged QQ owner message MUST NOT create desktop memory_cues rows
    const qqBridgeSource: { readonly kind: 'user'; readonly origin: 'avenlo-qq-owner'; readonly qqMessageId: string } = {
      kind: 'user',
      origin: 'avenlo-qq-owner',
      qqMessageId: 'qq-msg-cue-1',
    }
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我最喜欢喝燕麦拿铁，明天提醒我继续看方案' }],
      source: qqBridgeSource,
    }))
    await agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(readCues()).toHaveLength(0)

    // 2. Genuine desktop human message MUST still record desktop memory_cues
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '我平时写后端主要用 TypeScript 和 SQLite，下周提醒我复盘架构' }],
      source: { kind: 'user', rpcId: 'desktop-rpc-cue-1' },
    }))
    await agent.whenIdle()
    const deadline = Date.now() + 3_000
    while (readCues().length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const cues = readCues()
    expect(cues).toHaveLength(1)
    expect(cues[0]?.payload_json).toContain('TypeScript')
    expect(cues[0]?.payload_json).not.toContain('燕麦拿铁')
  })
})
