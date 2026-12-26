/**
 * Opt Round 4 benchmark suite: Memory SOTA storage/SQLite/recall/mutation/tombstone
 * and 16 MB workspace knowledge streaming slice reads.
 *
 * @module scripts/bench-avenlo-opt-r4
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '../packages/core/session/src/index.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../packages/avenlo/memory/src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx } from '../packages/avenlo/memory/src/core-memory-dao.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { MemoryRuntimeDb } from '../packages/avenlo/memory/src/runtime-db.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import { MemoryTombstoneStore } from '../packages/avenlo/memory/src/tombstone-abstention.ts'
import type { MemoryRecord, MemoryView } from '../packages/avenlo/memory/src/types.ts'
import { RagliteWorkspaceStore, type RagliteEngine } from '../packages/avenlo/knowledge/src/raglite/store.ts'
import type { MetricSummary } from './bench-avenlo-opt.ts'

/** Signature of the shared statistical summary helper exported by `bench-avenlo-opt.ts`. */
export type SummarizeMetricFn = (
  name: string,
  unit: MetricSummary['unit'],
  values: readonly number[],
  note: string,
) => MetricSummary

function makeBenchMemoryRecord(index: number, wsId: WorkspaceId, active: boolean): MemoryRecord {
  const now = new Date(Date.UTC(2026, 5, 1 + (index % 25), index % 24, index % 60, 0)).toISOString()
  const topics = ['rust-runtime', 'sqlite-tuning', 'ui-layout', 'voice-pipeline', 'deployment', 'companion-life'] as const
  const topic = topics[index % topics.length] ?? 'rust-runtime'
  const kinds = ['convention', 'pitfall', 'decision', 'feedback', 'profile'] as const
  const kind = kinds[index % kinds.length] ?? 'decision'
  const categories = ['user_fact', 'shared_experience', 'ai_background'] as const
  const category = categories[index % categories.length] ?? 'user_fact'
  const text = index % 3 === 0
    ? `工作区模块 ${String(index)}：Rust async Tokio 配置文件统一放置在 config/runtime-${String(index % 17)}.toml，错误处理禁止吞异常。`
    : `Workspace module ${String(index)} (${topic}): prefer deterministic WAL checkpoint and bounded batch size ${String(index % 32)}.`
  const branded = memoryId(`bench_r4_mem_${String(index).padStart(4, '0')}`)
  return {
    id: branded,
    factId: branded,
    serialNo: index + 1,
    scope: index % 4 === 0 ? { kind: 'global' } : { kind: 'workspace', workspaceId: wsId },
    category,
    kind,
    domain: index % 4 === 0 ? 'daily' : 'project',
    status: active ? 'active' : 'superseded',
    approvedBy: 'direct',
    text,
    topic,
    tags: [topic, index % 2 === 0 ? 'rust' : 'sqlite', `mod-${String(index % 16)}`],
    useCount: index % 7,
    createdAt: now,
    lastUsedAt: now,
    validFrom: now,
    ...(active ? {} : { validTo: now }),
    source: {
      sessionId: brandString<SessionId>('bench-r4-seed-sess'),
      seqs: [1],
      detail: `bench-seed-${String(index)}`,
      nature: 'reported',
    },
  }
}

/**
 * Execute all 5 Opt Round 4 benchmarks (Memory recall, single-record mutate,
 * RuntimeDb card sync, 2k-tombstone forget, and 16 MB knowledge slice read).
 * @param summarize - Shared median/p95/mean summary builder.
 * @returns Measured Opt Round 4 metric summaries.
 */
export async function benchRound4(summarize: SummarizeMetricFn): Promise<MetricSummary[]> {
  const metrics: MetricSummary[] = []
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-bench-r4-'))
  const wsId = brandString<WorkspaceId>('bench-r4-workspace')
  const sessId = brandString<SessionId>('bench-r4-session')
  const view: MemoryView = { sessionId: sessId, workspaceId: wsId }

  try {
    // Seed a realistic 2,000-record SQLite memory store (1,200 active + 800 superseded)
    const memDir = join(workDir, 'memory')
    await mkdir(memDir, { recursive: true })
    const dbPath = resolveCoreDbPath(memDir)
    const seedRecords: MemoryRecord[] = Array.from(
      { length: 2_000 },
      (_, i) => makeBenchMemoryRecord(i, wsId, i < 1_200),
    )
    const seedDb = openCoreDb(dbPath)
    seedDb.withImmediateTx((_db, prepare) => {
      for (const rec of seedRecords) upsertMemoryRecordInTx(prepare, rec)
      prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', ?)").run(String(seedRecords.length))
      bumpMemoryDocRevInTx(prepare)
    })
    closeCoreDb(dbPath)

    const store = await MemoryStore.open(memDir)
    try {
      // 1. MemoryStore.recall over 2,000 records (1,200 active + 800 superseded), 20x per sample
      const runRecallBatch = async (): Promise<void> => {
        for (let i = 0; i < 20; i += 1) {
          const query = i % 2 === 0
            ? 'Rust async Tokio 配置文件 错误处理'
            : 'deterministic WAL checkpoint sqlite-tuning bounded batch'
          const hits = await store.recall(query, view, undefined, 8)
          if (hits.length === 0) throw new Error('benchRound4: expected non-empty recall hits')
        }
      }
      await runRecallBatch()
      const recallTimes: number[] = []
      for (let r = 0; r < 15; r += 1) {
        const t0 = performance.now()
        await runRecallBatch()
        recallTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r4.memory_recall_2k_20x_ms',
        'ms',
        recallTimes,
        '20x MemoryStore.recall on SQLite-backed 2,000-record bilingual store (1,200 active + 800 superseded)',
      ))

      // 2. Single-record MemoryStore.remember mutations in 2,000-record SQLite store, 10x per sample
      let writeCounter = 0
      const runRememberBatch = async (): Promise<void> => {
        for (let i = 0; i < 10; i += 1) {
          writeCounter += 1
          await store.remember({
            scope: { kind: 'workspace', workspaceId: wsId },
            category: 'user_fact',
            kind: 'decision',
            text: `Opt R4 bench fact #${String(writeCounter)}: module_${String(writeCounter)} uses strict timeout ${String(100 + writeCounter)}ms.`,
            topic: `bench-topic-${String(writeCounter % 8)}`,
            tags: ['bench-r4', `tag-${String(writeCounter % 11)}`],
            source: { sessionId: sessId, seqs: [writeCounter], detail: 'bench-r4', nature: 'reported' },
          }, view, undefined, { approval: 'direct' })
        }
      }
      await runRememberBatch()
      const mutateTimes: number[] = []
      for (let r = 0; r < 8; r += 1) {
        const t0 = performance.now()
        await runRememberBatch()
        mutateTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r4.memory_remember_single_in_2k_10x_ms',
        'ms',
        mutateTimes,
        '10x MemoryStore.remember direct writes into 2,000-record SQLite store (diff + commit + sync)',
      ))
    } finally {
      store.close()
      closeCoreDb(dbPath)
    }

    // 3. MemoryRuntimeDb.syncRecords over 500 realistic bilingual active records
    const runtimeDir = join(workDir, 'runtime-db')
    await mkdir(runtimeDir, { recursive: true })
    const runtimeDbPath = resolveCoreDbPath(runtimeDir)
    const runtimeRecords = seedRecords.slice(0, 500)
    const runtimeDb = new MemoryRuntimeDb(runtimeDbPath)
    try {
      let commitSeq = 1
      runtimeDb.syncRecords(runtimeRecords, commitSeq)
      const syncTimes: number[] = []
      for (let r = 0; r < 10; r += 1) {
        commitSeq += 1
        const t0 = performance.now()
        const ok = runtimeDb.syncRecords(runtimeRecords, commitSeq)
        if (!ok) throw new Error('benchRound4: runtimeDb.syncRecords returned false')
        syncTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r4.runtime_db_sync_records_500_ms',
        'ms',
        syncTimes,
        'MemoryRuntimeDb.syncRecords over 500 bilingual active records in avenlo-core.sqlite',
      ))
    } finally {
      runtimeDb.close()
      closeCoreDb(runtimeDbPath)
    }

    // 4. Tombstone recordForgetInTx across 2,000 existing tombstones (20x per sample)
    const tombDir = join(workDir, 'tombstones')
    await mkdir(tombDir, { recursive: true })
    const tombDbPath = resolveCoreDbPath(tombDir)
    const tombCore = openCoreDb(tombDbPath)
    const tombStore = new MemoryTombstoneStore(tombDbPath, tombCore)
    try {
      tombCore.withImmediateTx((db, prepare) => {
        const initialBatch = Array.from({ length: 2_000 }, (_, i) => ({
          id: memoryId(`tomb_seed_${String(i)}`),
          text: `已遗忘的历史事实条目 ${String(i)}：旧服务地址 http://legacy-${String(i)}.local:8080/api`,
          scope: { kind: 'workspace' as const, workspaceId: wsId },
          category: 'user_fact' as const,
        }))
        tombStore.recordForgetInTx(db, prepare, initialBatch, 'bench-seed')
      })
      let forgetSeq = 0
      const runForgetBatch = (): void => {
        tombCore.withImmediateTx((db, prepare) => {
          for (let i = 0; i < 20; i += 1) {
            forgetSeq += 1
            tombStore.recordForgetInTx(db, prepare, [{
              id: memoryId(`tomb_hot_${String(forgetSeq)}`),
              text: `已遗忘的历史事实条目 ${String((forgetSeq * 17) % 2_000)}：旧服务地址 http://legacy-${String((forgetSeq * 17) % 2_000)}.local:8080/api`,
              scope: { kind: 'workspace', workspaceId: wsId },
              category: 'user_fact',
            }], 'bench-forget')
          }
        })
      }
      runForgetBatch()
      const tombTimes: number[] = []
      for (let r = 0; r < 15; r += 1) {
        const t0 = performance.now()
        runForgetBatch()
        tombTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r4.tombstone_record_forget_in_2k_20x_ms',
        'ms',
        tombTimes,
        '20x MemoryTombstoneStore.recordForgetInTx deduplicating against 2,000 persisted SQLite tombstones',
      ))
    } finally {
      tombStore.close()
      closeCoreDb(tombDbPath)
    }

    // 5. RagliteWorkspaceStore.read lines 1..50 from a real 16 MB UTF-8 workspace text document
    const kbWorkspace = join(workDir, 'kb-workspace')
    const kbStorage = join(workDir, 'kb-storage')
    await mkdir(kbWorkspace, { recursive: true })
    await mkdir(kbStorage, { recursive: true })
    const largeLine = '2026-12-26T00:00:00Z [INFO] Avenlo knowledge benchmark line with mixed ASCII and 中文日志内容用于测试大文件按行切片性能。\n'
    const lineCount = Math.ceil((16 * 1024 * 1024) / Buffer.byteLength(largeLine, 'utf8'))
    const payloadBuf = Buffer.from(largeLine.repeat(lineCount), 'utf8')
    const engine: RagliteEngine = {
      replace: () => Promise.resolve(),
      search: () => Promise.resolve([]),
    }
    const kbStore = new RagliteWorkspaceStore(kbWorkspace, 'bench-r4-kb-hash', kbStorage, engine, {
      workspaceId: wsId,
      maxFileBytes: 32 * 1024 * 1024,
      retrievalMode: 'lexical',
    })
    const logicalKbPath = '.avenlo/knowledge/huge-log-16mb.txt'
    try {
      const uploadController = new AbortController()
      await kbStore.importOriginal({
        name: 'huge-log-16mb.txt',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payloadBuf.buffer, payloadBuf.byteOffset, payloadBuf.byteLength))
            controller.close()
          },
        }),
        signal: uploadController.signal,
        validateWorkspace: () => Promise.resolve(),
        reportIncomplete: () => undefined,
      })
      const warmSlice = await kbStore.read(logicalKbPath, { startLine: 1, endLine: 50 })
      if (warmSlice.stale || warmSlice.content.length === 0) {
        throw new Error('benchRound4: expected non-empty non-stale 16MB knowledge slice')
      }
      const sliceTimes: number[] = []
      for (let r = 0; r < 10; r += 1) {
        const t0 = performance.now()
        const res = await kbStore.read(logicalKbPath, { startLine: 1, endLine: 50 })
        if (res.stale || res.endLine !== 50) throw new Error('benchRound4: unexpected slice bounds')
        sliceTimes.push(performance.now() - t0)
      }
      metrics.push(summarize(
        'r4.knowledge_read_slice_16mb_text_ms',
        'ms',
        sliceTimes,
        'RagliteWorkspaceStore.read(startLine=1, endLine=50) on a 16 MiB indexed UTF-8 text document',
      ))
    } finally {
      await kbStore.close()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
  return metrics
}
