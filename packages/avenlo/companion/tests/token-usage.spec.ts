import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import {
  apply as applyTokenUsage,
  backfillPersistedSessions,
  computeHeatmapThresholds,
  Config as TokenUsageConfig,
  estimateModelReferenceCost,
  extractSessionEventTokenSample,
  normalizeBackfillRevision,
  TokenUsageStore,
  TokenUsageUiRemote,
} from '../src/token-usage.ts'
import { AttentionArbiter } from '../src/attention-arbiter.ts'
import { closeAllCompanionCoreDbs } from '../src/core-db-client.ts'
import { CompanionGenerationBridge } from '../src/generation.ts'
import { CompanionStore } from '../src/store.ts'
import type { AvenloCoreDbPort } from '../src/service-contracts.ts'

function createInMemoryCoreDb(): { readonly port: AvenloCoreDbPort; readonly db: DatabaseSync; readonly cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avenlo-token-usage-'))
  const dbPath = join(dir, 'avenlo-core.sqlite')
  const db = new DatabaseSync(dbPath)
  const port: AvenloCoreDbPort = {
    dbPath,
    withRead(fn, fallback) {
      try {
        return fn(db, sql => db.prepare(sql))
      } catch {
        return fallback
      }
    },
    withImmediateTx(fn) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const res = fn(db, sql => db.prepare(sql))
        db.exec('COMMIT')
        return res
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    getSqliteDataVersion: () => 1,
    notifyDomainChanged: () => {},
    subscribeDomainChanged: () => () => {},
    close: () => { db.close() },
  }
  return {
    port,
    db,
    cleanup: () => {
      try {
        db.close()
      } catch (_alreadyClosed) {
        // Test case may have already closed db before teardown; rmSync still removes the temp dir.
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
})

describe('avenlo-token-usage store, backfill, and remote', () => {
  it('aggregates daily samples across all 5 surfaces, computes quantile heatmap levels, streaks, KV-cache hit rate, and reference cost', () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const store = new TokenUsageStore(fixture.port)

    // Anchor "today" to 2026-06-15 UTC (tz offset = 0).
    const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0)
    store.recordSample({
      source: 'chat',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      inputTokens: 20_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 0,
      outputTokens: 10_000,
      callCount: 4,
      day: '2026-06-15',
      occurredAtMs: nowMs,
    })
    store.recordSample({
      source: 'qq',
      provider: 'aliyun-bailian',
      model: 'qwen3.8-omni-flash',
      inputTokens: 5_000,
      cacheReadTokens: 5_000,
      outputTokens: 2_000,
      day: '2026-06-14',
      occurredAtMs: nowMs - 86_400_000,
    })
    store.recordSample({
      source: 'voice',
      provider: 'aliyun-bailian',
      model: 'qwen3.8-omni-flash',
      inputTokens: 15_000,
      outputTokens: 5_000,
      day: '2026-06-13',
      occurredAtMs: nowMs - 2 * 86_400_000,
    })
    store.recordSample({
      source: 'companion',
      provider: 'local-custom',
      model: 'custom-unpriced-model',
      inputTokens: 1_500,
      outputTokens: 500,
      estimated: true,
      day: '2026-06-10',
      occurredAtMs: nowMs - 5 * 86_400_000,
    })

    const overview = store.queryOverview({ days: 90, timezoneOffsetMinutes: 0 }, { nowMs })
    expect(overview.range.days).toBe(90)
    expect(overview.range.today).toBe('2026-06-15')
    expect(overview.heatmap).toHaveLength(90)
    expect(overview.totals.totalTokens).toBe(144_000)
    expect(overview.totals.exactTokens).toBe(142_000)
    expect(overview.totals.estimatedTokens).toBe(2_000)
    // Cache hit rate = 85_000 / (41_500 + 85_000 + 0) = 85_000 / 126_500
    expect(overview.totals.cacheHitRate).toBeCloseTo(85_000 / 126_500, 5)
    expect(overview.streaks.currentStreakDays).toBe(3)
    expect(overview.streaks.longestStreakDays).toBe(3)
    expect(overview.streaks.activeDays).toBe(4)
    expect(overview.streaks.peakDay).toEqual({ day: '2026-06-15', totalTokens: 110_000 })

    // Peak day gets highest intensity (4), quietest active day gets level 1, empty days get 0.
    const cellPeak = overview.heatmap.find(c => c.day === '2026-06-15')
    const cellLow = overview.heatmap.find(c => c.day === '2026-06-10')
    const cellEmpty = overview.heatmap.find(c => c.day === '2026-06-12')
    expect(cellPeak?.level).toBe(4)
    expect(cellLow?.level).toBe(1)
    expect(cellEmpty?.level).toBe(0)

    // Unknown/custom models return null cost rather than fabricated numbers.
    const customRow = overview.byModel.find(r => r.model === 'custom-unpriced-model')
    expect(customRow?.estimatedUsd).toBeNull()
    expect(customRow?.estimatedCny).toBeNull()

    // DeepSeek reference pricing matches accurately.
    const dsRow = overview.byModel.find(r => r.model === 'deepseek-chat')
    expect(dsRow?.estimatedUsd).toBeGreaterThan(0)
    expect(overview.totals.cost.cacheSavedUsd).toBeGreaterThan(0)

    // Day detail drill-down validates format and returns single-day split.
    const detail = store.queryDayDetail('2026-06-15')
    expect(detail.totals.totalTokens).toBe(110_000)
    expect(detail.byModel).toHaveLength(1)
    expect(() => store.queryDayDetail('2026-02-31')).toThrow(RangeError)
  })

  it('prevents double-counting between live session/event and persistence backfill, and skips forked inheritedEventCount prefixes', async () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const store = new TokenUsageStore(fixture.port)

    const makeAssistantEvent = (seq: number, time: number, input: number, cacheRead: number, output: number): SessionEvent<'assistant/message'> => ({
      seq: SessionSeq(seq),
      time,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: MessageId(`msg-${seq}`),
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
        },
        usage: {
          inputTokens: input,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: 0,
          outputTokens: output,
          totalTokens: input + cacheRead + output,
        },
        stream: [],
      },
    })

    const t0 = Date.UTC(2026, 5, 15, 8, 0, 0)
    const ev1 = makeAssistantEvent(1, t0, 1_000, 3_000, 500)
    const ev2 = makeAssistantEvent(2, t0 + 1000, 2_000, 4_000, 600)

    // 1. Out-of-order live event writes seq=2 BEFORE backfill has scanned seq=1.
    const liveSample = extractSessionEventTokenSample(ev2)
    expect(liveSample).not.toBeNull()
    expect(store.recordLiveSessionEvent('sess-parent', 2, liveSample!.sample)).toBe(true)
    // Duplicate live event on seq=2 must be ignored.
    expect(store.recordLiveSessionEvent('sess-parent', 2, liveSample!.sample)).toBe(false)

    // 2. Backfill uses real SessionPersistenceSnapshot ({ header: { id }, revision }) shape:
    //    parent has seq=1 (unseen) and seq=2 (already ingested live), plus forked child with inheritedEventCount=3.
    const ctx = new Context()
    const fakePersistence = {
      list: async () => [
        { header: { id: 'sess-parent' }, revision: 'rev-1' },
        { header: { id: 'sess-fork' }, revision: 'rev-f1' },
      ],
      open: async (id: string) => ({
        inheritedEventCount: id === 'sess-fork' ? 3 : 0,
        read: async (offset = 0) => {
          if (id === 'sess-parent') {
            const all = [ev1, ev2].filter(e => e.seq >= offset)
            return { events: all }
          }
          // Fork inherits seq 0..2 from parent and only adds seq=3.
          const evFork3 = makeAssistantEvent(3, t0 + 2000, 500, 1_500, 200)
          return { events: [ev1, ev2, evFork3].filter(e => e.seq >= offset) }
        },
        close: async () => {},
      }),
    }
    ctx.provide('sessionPersistence' as never)
    ctx.set('sessionPersistence' as never, fakePersistence as never)

    const pass1 = await backfillPersistedSessions(ctx, store)
    expect(pass1.scannedSessions).toBe(2)
    expect(pass1.ingestedEvents).toBe(2) // parent seq=1 (NOT skipped!) + fork seq=3 (seq=2 & inherited prefix deduplicated!)

    // 3. Second backfill pass with identical revisions skips everything cleanly.
    const pass2 = await backfillPersistedSessions(ctx, store)
    expect(pass2.scannedSessions).toBe(0)
    expect(pass2.ingestedEvents).toBe(0)

    const overview = store.queryOverview({ days: 90 }, { nowMs: t0 })
    // Total = (1000+3000+500) + (2000+4000+600) + (500+1500+200) = 4500 + 6600 + 2200 = 13300
    expect(overview.totals.totalTokens).toBe(13_300)
    expect(overview.totals.callCount).toBe(3)
    await ctx.fiber.dispose()
  })

  it('folds historical companion_surf_log rows idempotently into surf source', () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const nowMs = Date.UTC(2026, 5, 15, 10, 0, 0)
    fixture.db.exec(`
      CREATE TABLE companion_surf_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        tokens_used INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO companion_surf_log (platform, tokens_used, created_at_ms) VALUES ('bilibili', 850, ${nowMs});
      INSERT INTO companion_surf_log (platform, tokens_used, created_at_ms) VALUES ('douyin', 420, ${nowMs});
    `)
    const store = new TokenUsageStore(fixture.port)
    expect(store.syncSurfLogRows(nowMs)).toBe(2)
    expect(store.syncSurfLogRows(nowMs)).toBe(0)

    const overview = store.queryOverview({ days: 90, source: 'surf', timezoneOffsetMinutes: 0 }, { nowMs })
    expect(overview.totals.totalTokens).toBe(1_270)
    expect(overview.totals.estimatedTokens).toBe(1_270)
  })

  it('enforces owner principal authorization on TokenUsageUiRemote and ingests live Cordis events via plugin apply()', async () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const ctx = new Context()
    ctx.provide('avenloCoreDb' as never)
    ctx.set('avenloCoreDb' as never, fixture.port as never)
    applyTokenUsage(ctx, TokenUsageConfig({}))

    // Live cross-surface event ingestion via Cordis bus (anchored to current UTC day).
    const nowMs = Date.now()
    ;(ctx as { emit(e: string, p: unknown): void }).emit('avenlo/token-usage-recorded', {
      source: 'qq',
      provider: 'aliyun-bailian',
      model: 'qwen3.8-omni-flash',
      inputTokens: 1_200,
      cacheReadTokens: 800,
      outputTokens: 300,
      occurredAtMs: nowMs,
    })

    const svc = ctx.get('avenloTokenUsage')
    expect(svc?.getOverview({ days: 90 }).totals.totalTokens).toBe(2_300)

    // Remote rejects non-owner principal.
    const remote = ctx.get('avenloTokenUsageUi') as TokenUsageUiRemote
    expect(remote).toBeInstanceOf(TokenUsageUiRemote)
    await expect(remote.getOverview({ days: 90 })).rejects.toThrow(/拥有者/u)

    expect(computeHeatmapThresholds([10, 20, 30, 40])).toEqual([10, 20, 30])
    expect(estimateModelReferenceCost('unknown', 'local-llama', { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 500 })).toBeNull()
    await ctx.fiber.dispose()
  })

  it('never emits fake token usage on failed zero-output background calls, and records real provider/model and usage on success', async () => {
    const fixture = createInMemoryCoreDb()
    const companionDir = mkdtempSync(join(tmpdir(), 'avenlo-companion-usage-'))
    const store = await CompanionStore.open(join(companionDir, 'companion.sqlite'))
    const ctx = new Context()
    const lifetime = new AbortController()
    const nowMs = Date.now()
    const arbiter = new AttentionArbiter({
      now: () => nowMs,
      maxDailyBackgroundCalls: 10,
      maxDailyBackgroundTokens: 100_000,
    })

    let nextPrepareImpl: () => Promise<{
      readonly config: Record<string, unknown>
      stream(): AsyncIterable<Record<string, unknown>>
    }> = async () => ({
      config: {},
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNAUTHORIZED', message: 'Missing API key' } } }
      },
    })
    let currentRoute = { provider: 'deepseek-official', model: 'deepseek-chat' }

    ctx.provide('avenloCoreDb' as never)
    ctx.set('avenloCoreDb' as never, fixture.port as never)
    ctx.provide('avenloAttentionArbiter' as never)
    ctx.set('avenloAttentionArbiter' as never, arbiter as never)
    ctx.provide('agentDefaultModel' as never)
    ctx.set('agentDefaultModel' as never, { currentSelection: () => currentRoute } as never)
    ctx.provide('llm' as never)
    ctx.set('llm' as never, {
      available: true,
      resolveModelInfo: async () => ({ provider: currentRoute.provider, id: currentRoute.model, name: currentRoute.model }),
      prepareCall: async () => nextPrepareImpl(),
    } as never)
    await ctx.plugin(AuxiliaryModel, {
      sameProviderSiblings: { 'deepseek-official': ['*'], 'aliyun-bailian': ['*'] },
    })

    applyTokenUsage(ctx, TokenUsageConfig({}))
    const bridge = new CompanionGenerationBridge(ctx, store, lifetime.signal)
    const emitted: Array<Readonly<Record<string, unknown>>> = []
    const off = ctx.on('avenlo/token-usage-recorded', (sample) => {
      emitted.push(sample)
    }, { global: true })

    cleanups.push(() => {
      off()
      bridge.dispose()
      lifetime.abort()
      arbiter.dispose()
      void ctx.fiber.dispose()
      closeAllCompanionCoreDbs()
      fixture.cleanup()
      rmSync(companionDir, { recursive: true, force: true })
    })

    // 1. Failed call (missing API key / 0 output / no real usage) must NOT emit token usage,
    //    while still consuming 1 arbiter call slot (with 0 billed tokens) to prevent infinite retries.
    await expect(
      bridge.generateSilently('monthly', '2026-06-15', new AbortController().signal, { scheduled: true }),
    ).rejects.toThrow(/Missing API key/u)
    expect(emitted).toHaveLength(0)
    expect(ctx.get('avenloTokenUsage')?.getOverview({ days: 90 }).totals.totalTokens).toBe(0)
    expect(ctx.get('avenloTokenUsage')?.getOverview({ days: 90 }).byModel).toEqual([])
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 1, usedTokens: 0 })

    // 2. Successful call with real stream usage records exact provider/model and exact token counters.
    nextPrepareImpl = async () => ({
      config: {},
      stream: async function* () {
        yield { type: 'text-delta', text: JSON.stringify({ text: '今天安静看了一会儿书。', moodLabel: '温和' }) }
        yield {
          type: 'usage',
          usage: { inputTokens: 320, cacheReadTokens: 180, outputTokens: 95, totalTokens: 595 },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    await expect(
      bridge.generateSilently('diary', '2026-06-15', new AbortController().signal, { scheduled: true }),
    ).resolves.toMatchObject({ ok: true })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      source: 'companion',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      inputTokens: 320,
      cacheReadTokens: 180,
      outputTokens: 95,
      totalTokens: 595,
      callCount: 1,
      estimated: false,
    })
    const overviewAfterExact = ctx.get('avenloTokenUsage')?.getOverview({ days: 90 })
    expect(overviewAfterExact?.totals.totalTokens).toBe(595)
    expect(overviewAfterExact?.totals.exactTokens).toBe(595)
    expect(overviewAfterExact?.totals.estimatedTokens).toBe(0)
    expect(overviewAfterExact?.byModel).toEqual([
      expect.objectContaining({ provider: 'deepseek-official', model: 'deepseek-chat', totalTokens: 595, callCount: 1 }),
    ])
    expect(arbiter.getBackgroundLlmBudget(nowMs)).toMatchObject({ usedCalls: 2, usedTokens: 595 })

    // 3. Successful call with real text output but no stream usage falls back to estimated tokens
    //    while still attributing the real resolved provider/model (never fake `companion-${kind}`).
    currentRoute = { provider: 'aliyun-bailian', model: 'qwen3-plus' }
    nextPrepareImpl = async () => ({
      config: {},
      stream: async function* () {
        yield { type: 'text-delta', text: JSON.stringify({ wakeHour: 8, sleepHour: 23, note: '规律作息' }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    await expect(
      bridge.generateSilently('schedule', '2026-06-15', new AbortController().signal),
    ).resolves.toMatchObject({ ok: true })
    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toMatchObject({
      source: 'companion',
      provider: 'aliyun-bailian',
      model: 'qwen3-plus',
      callCount: 1,
      estimated: true,
    })
    expect(Number(emitted[1]?.['outputTokens'])).toBeGreaterThan(0)
    expect(Number(emitted[1]?.['totalTokens'])).toBeGreaterThan(0)
  })

  it('returns getOverview and getDayDetail immediately while background backfill is pending, and filters day detail by source', async () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const store = new TokenUsageStore(fixture.port)
    const nowMs = Date.now()
    const today = new Date(nowMs)
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    store.recordSample({
      source: 'chat',
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      inputTokens: 8_000,
      outputTokens: 2_000,
      day,
      occurredAtMs: nowMs,
    })
    store.recordSample({
      source: 'qq',
      provider: 'aliyun-bailian',
      model: 'qwen3-plus',
      inputTokens: 3_000,
      outputTokens: 1_000,
      day,
      occurredAtMs: nowMs,
    })

    let resolveList!: (items: readonly unknown[]) => void
    const listPending = new Promise<readonly unknown[]>((resolve) => { resolveList = resolve })
    const ctx = new Context()
    ctx.provide('avenloCoreDb' as never)
    ctx.set('avenloCoreDb' as never, fixture.port as never)
    ctx.provide('sessionPersistence' as never)
    ctx.set('sessionPersistence' as never, {
      list: () => listPending,
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    } as never)
    applyTokenUsage(ctx, TokenUsageConfig({}))

    const ownerSignal = new AbortController().signal
    const ownerRemote = ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } }, signal: ownerSignal } as never,
    }).avenloTokenUsageUi

    // Both getOverview and getDayDetail must resolve from SQLite immediately without awaiting listPending.
    const overview = await ownerRemote.getOverview({ days: 90 }, ownerSignal)
    expect(overview.backfilling).toBe(true)
    expect(overview.totals.totalTokens).toBe(14_000)

    const allDetail = await ownerRemote.getDayDetail(day, ownerSignal)
    expect(allDetail.totals.totalTokens).toBe(14_000)

    const qqDetail = await ownerRemote.getDayDetail({ day, source: 'qq' }, ownerSignal)
    expect(qqDetail.totals.totalTokens).toBe(4_000)
    expect(qqDetail.bySource.find(row => row.source === 'qq')?.totalTokens).toBe(4_000)
    expect(qqDetail.bySource.find(row => row.source === 'chat')?.totalTokens).toBe(0)
    expect(ctx.get('avenloTokenUsage')?.getDayDetail(day, 'chat').totals.totalTokens).toBe(10_000)

    // Completing the slow backfill clears backfilling on subsequent reads.
    resolveList([])
    await new Promise((resolve) => { setImmediate(resolve) })
    await new Promise((resolve) => { setImmediate(resolve) })
    const warmOverview = await ownerRemote.getOverview({ days: 90 }, ownerSignal)
    expect(warmOverview.backfilling).toBe(false)
    await ctx.fiber.dispose()
  })

  it('normalizes historical fileRevision:corpusDigest tokens, caches failed revisions, and emits one coalesced notification per pass', async () => {
    expect(normalizeBackfillRevision('100:200:4096:1700000000000000000:1700000000000000000:abcdef0123456789'))
      .toBe('100:200:4096:1700000000000000000:1700000000000000000')
    expect(normalizeBackfillRevision('100:200:4096:1700000000000000000:1700000000000000000'))
      .toBe('100:200:4096:1700000000000000000:1700000000000000000')
    expect(normalizeBackfillRevision('rev-1')).toBe('rev-1')

    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const store = new TokenUsageStore(fixture.port)
    const t0 = Date.UTC(2026, 5, 15, 8, 0, 0)

    const makeEvent = (seq: number, tokens: number): SessionEvent<'assistant/message'> => ({
      seq: SessionSeq(seq),
      time: t0,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: MessageId(`hist-msg-${seq}`),
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
        },
        usage: { inputTokens: tokens, outputTokens: 100, totalTokens: tokens + 100 },
        stream: [],
      },
    })

    // Seed a legacy 6-segment cursor (as stored before normalization) so upgrading users skip immediately.
    store.recordSessionEvents('sess-legacy', '1:2:3:100:100:oldCorpusDigest', 1, [])

    let corpusSuffix = 'corpusDigestA'
    let corruptRev = '9:9:50:150:150'
    let corruptFails = true
    const opened: string[] = []
    const ctx = new Context()
    ctx.provide('sessionPersistence' as never)
    ctx.set('sessionPersistence' as never, {
      list: async () => [
        { header: { id: 'sess-legacy' }, revision: `1:2:3:100:100:${corpusSuffix}` },
        { header: { id: 'sess-hist-1' }, revision: `1:2:4:200:200:${corpusSuffix}` },
        { header: { id: 'sess-hist-2' }, revision: `1:2:5:300:300:${corpusSuffix}` },
        { header: { id: 'sess-corrupt' }, revision: `${corruptRev}:${corpusSuffix}` },
      ],
      open: async (id: string) => {
        opened.push(id)
        if (id === 'sess-corrupt' && corruptFails) {
          throw new Error('corrupt jsonl header')
        }
        return {
          read: async () => ({ events: [makeEvent(1, 500)] }),
          close: async () => {},
        }
      },
    } as never)

    const failedRevisions = new Map<string, string>()
    let notifications = 0
    const unsub = store.subscribe(() => { notifications += 1 })

    const pass1 = await backfillPersistedSessions(ctx, store, { failedRevisions })
    expect(pass1).toEqual({ scannedSessions: 2, ingestedEvents: 2, hasMore: false })
    // Newest-first order by mtimeNs (300 -> 200 -> 150); sess-legacy skipped despite different corpus digest!
    expect(opened).toEqual(['sess-hist-2', 'sess-hist-1', 'sess-corrupt'])
    // Both ingested sessions coalesced into ONE store change notification.
    expect(notifications).toBe(1)

    // Pass 2: corpus digest changes (every chat message changes corpusDigest), nothing should re-open.
    corpusSuffix = 'corpusDigestB'
    opened.length = 0
    const pass2 = await backfillPersistedSessions(ctx, store, { failedRevisions })
    expect(pass2).toEqual({ scannedSessions: 0, ingestedEvents: 0, hasMore: false })
    expect(opened).toEqual([])

    // Pass 3: corrupt session file revision changes and becomes readable -> retried and ingested.
    corruptRev = '9:9:99:400:400'
    corruptFails = false
    const pass3 = await backfillPersistedSessions(ctx, store, { failedRevisions })
    expect(pass3).toEqual({ scannedSessions: 1, ingestedEvents: 1, hasMore: false })
    expect(opened).toEqual(['sess-corrupt'])

    unsub()
    await ctx.fiber.dispose()
  })

  it('self-schedules continuation slices and notifies UI even when the final slice ingests zero new events', async () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    const t0 = Date.now()
    const opened: string[] = []

    const ctx = new Context()
    ctx.provide('avenloCoreDb' as never)
    ctx.set('avenloCoreDb' as never, fixture.port as never)
    ctx.provide('sessionPersistence' as never)
    ctx.set('sessionPersistence' as never, {
      list: async () => [
        { header: { id: 'sess-older-empty' }, revision: '1:1:10:100:100' },
        { header: { id: 'sess-newer-slow' }, revision: '1:2:20:500:500' },
      ],
      open: async (id: string) => {
        opened.push(id)
        if (id === 'sess-newer-slow') {
          await new Promise((resolve) => { setTimeout(resolve, 115) })
          return {
            read: async () => ({
              events: [{
                seq: SessionSeq(1),
                time: t0,
                type: 'assistant/message',
                surfaceOp: 'append',
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    id: MessageId('cont-1'),
                    role: 'assistant',
                    content: [{ type: 'text', text: 'done' }],
                    source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
                  },
                  usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1_000 },
                  stream: [],
                },
              }],
            }),
            close: async () => {},
          }
        }
        // Final slice has zero assistant usage events.
        return {
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    } as never)

    applyTokenUsage(ctx, TokenUsageConfig({ onDemandBackfillBudgetMs: 100, minBackfillIntervalMs: 60_000 }))
    const remote = ctx.get('avenloTokenUsageUi') as TokenUsageUiRemote
    const changedSpy = vi.spyOn(remote, 'changed')
    const ownerSignal = new AbortController().signal
    const ownerRemote = ctx.extend({
      invocation: { peer: { principal: { kind: 'owner' } }, signal: ownerSignal } as never,
    }).avenloTokenUsageUi

    const firstOverview = await ownerRemote.getOverview({ days: 90 }, ownerSignal)
    expect(firstOverview.backfilling).toBe(true)

    // Wait for slice 1 (~115ms) + continuation yield (120ms) + slice 2 to finish.
    await new Promise((resolve) => { setTimeout(resolve, 380) })

    expect(opened).toEqual(['sess-newer-slow', 'sess-older-empty'])
    // Slice 1 notified on 1 ingested event; slice 2 notified on backfilling true -> false despite 0 new events.
    expect(changedSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
    const doneOverview = await ownerRemote.getOverview({ days: 90 }, ownerSignal)
    expect(doneOverview.backfilling).toBe(false)
    expect(doneOverview.totals.totalTokens).toBe(1_000)
    await ctx.fiber.dispose()
  })

  it('skips SQLite write transactions in syncSurfLogRows when companion_surf_log is absent, empty, or already caught up', () => {
    const fixture = createInMemoryCoreDb()
    cleanups.push(fixture.cleanup)
    let writeTxCount = 0
    const instrumentedPort: AvenloCoreDbPort = {
      ...fixture.port,
      withImmediateTx(fn) {
        writeTxCount += 1
        return fixture.port.withImmediateTx(fn)
      },
    }
    const store = new TokenUsageStore(instrumentedPort)
    const nowMs = Date.UTC(2026, 5, 15, 10, 0, 0)

    // 1. Table does not exist -> zero write transactions.
    expect(store.syncSurfLogRows(nowMs)).toBe(0)
    expect(writeTxCount).toBe(0)

    // 2. Table exists but empty -> zero write transactions.
    fixture.db.exec(`
      CREATE TABLE companion_surf_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        tokens_used INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `)
    expect(store.syncSurfLogRows(nowMs)).toBe(0)
    expect(writeTxCount).toBe(0)

    // 3. New row arrives -> exactly 1 write transaction.
    fixture.db.exec(`INSERT INTO companion_surf_log (platform, tokens_used, created_at_ms) VALUES ('bilibili', 600, ${nowMs});`)
    expect(store.syncSurfLogRows(nowMs)).toBe(1)
    expect(writeTxCount).toBe(1)

    // 4. Caught up -> zero additional write transactions.
    expect(store.syncSurfLogRows(nowMs)).toBe(0)
    expect(writeTxCount).toBe(1)
  })
})
