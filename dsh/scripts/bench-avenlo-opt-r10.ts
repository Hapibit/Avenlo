/**
 * Opt Round 10 full-stack endurance soak, scale-resilience, memory-residency,
 * and final client-bundle verification suite (`release/dsh-0.4-avenlo-opt10`).
 *
 * @module scripts/bench-avenlo-opt-r10
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionId } from '../packages/core/session/src/index.ts'
import SessionStore from '../packages/core/session-store/src/index.ts'
import { MessageId, ToolCallId } from '../packages/llm/llm/src/brand.ts'
import { createUserMessage } from '../packages/llm/llm/src/message.ts'
import type { RequestMessage } from '../packages/llm/llm/src/types.ts'
import TokenMeter from '../packages/llm/token-meter/src/index.ts'
import SessionProjectionRegistry from '../packages/session/session-projection/src/index.ts'
import { createDetachedSession, MemorySessionDataService } from '../packages/test-support/agent-loop-testkit/src/index.ts'
import { deepFreeze } from '../packages/util/values/src/index.ts'
import {
  selectMarathonPrefixFoldRange,
  selectProactiveFoldRange,
} from '../packages/compaction/compaction-basic/src/agent-fold.ts'
import {
  extractStructuredAnchors,
  formatStructuredAnchors,
} from '../packages/compaction/compaction-basic/src/summarizer.ts'
import { BlockStatsTracker } from '../packages/compaction/compaction-tool-result-pruner/src/json-prune.ts'
import {
  getOrBuildLayer1Snapshot,
  planStaleReadReplacements,
  type CachedSurfaceLayer1Snapshot,
} from '../packages/compaction/compaction-tool-result-pruner/src/layer1-planners.ts'
import type { SessionToolCallIndex } from '../packages/compaction/compaction-tool-result-pruner/src/tool-parsers.ts'
import ToolResultPruner from '../packages/compaction/compaction-tool-result-pruner/src/index.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { slicePlainTextHandle } from '../packages/avenlo/knowledge/src/parsers-streaming.ts'
import { closeCoreDb, openCoreDb, resolveCoreDbPath } from '../packages/avenlo/memory/src/core-db.ts'
import { bumpMemoryDocRevInTx, upsertMemoryRecordInTx } from '../packages/avenlo/memory/src/core-memory-dao.ts'
import { memoryId } from '../packages/avenlo/memory/src/durable.ts'
import { MemoryStore } from '../packages/avenlo/memory/src/store.ts'
import { MemoryTombstoneStore } from '../packages/avenlo/memory/src/tombstone-abstention.ts'
import type { MemoryRecord, MemoryView } from '../packages/avenlo/memory/src/types.ts'
import type { MetricSummary } from './bench-avenlo-opt.ts'
import type { SummarizeMetricFn } from './bench-avenlo-opt-r4.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_CLIENT_CHUNK_RE = /^client(?:\.[A-Za-z0-9][A-Za-z0-9._-]*)?\.js$/u

function makeSoakMemoryRecord(index: number, wsId: WorkspaceId, active: boolean): MemoryRecord {
  const now = new Date(Date.UTC(2026, 6, 1 + (index % 25), index % 24, index % 60, 0)).toISOString()
  const topics = ['rust-runtime', 'sqlite-tuning', 'ui-layout', 'voice-pipeline', 'deployment', 'companion-life'] as const
  const topic = topics[index % topics.length] ?? 'rust-runtime'
  const kinds = ['convention', 'pitfall', 'decision', 'feedback', 'profile'] as const
  const kind = kinds[index % kinds.length] ?? 'decision'
  const categories = ['user_fact', 'shared_experience', 'ai_background'] as const
  const category = categories[index % categories.length] ?? 'user_fact'
  const text = index % 3 === 0
    ? `长稳压测模块 ${String(index)}：Rust Tokio 运行时配置写入 config/soak-${String(index % 23)}.toml，禁止静默吞错。`
    : `Soak module ${String(index)} (${topic}): enforce WAL checkpointing and bounded queue depth ${String(index % 64)}.`
  const branded = memoryId(`soak_r10_mem_${String(index).padStart(5, '0')}`)
  return {
    id: branded,
    factId: branded,
    serialNo: index + 1,
    scope: index % 5 === 0 ? { kind: 'global' } : { kind: 'workspace', workspaceId: wsId },
    category,
    kind,
    domain: index % 5 === 0 ? 'daily' : 'project',
    status: active ? 'active' : 'superseded',
    approvedBy: 'direct',
    text,
    topic,
    tags: [topic, index % 2 === 0 ? 'rust' : 'sqlite', `soak-${String(index % 32)}`],
    useCount: index % 9,
    createdAt: now,
    lastUsedAt: now,
    validFrom: now,
    ...(active ? {} : { validTo: now }),
    source: {
      sessionId: brandString<SessionId>('bench-r10-seed-sess'),
      seqs: [1],
      detail: `soak-seed-${String(index)}`,
      nature: 'reported',
    },
  }
}

async function runMemory10kSoak(workDir: string, wsId: WorkspaceId, sessId: SessionId): Promise<number[]> {
  const memDir = join(workDir, 'memory-10k')
  await mkdir(memDir, { recursive: true })
  const dbPath = resolveCoreDbPath(memDir)
  const seedRecords: MemoryRecord[] = Array.from(
    { length: 10_000 },
    (_, i) => makeSoakMemoryRecord(i, wsId, i < 6_000),
  )
  const seedDb = openCoreDb(dbPath)
  seedDb.withImmediateTx((_db, prepare) => {
    for (const rec of seedRecords) upsertMemoryRecordInTx(prepare, rec)
    prepare("INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('commit_seq', ?)").run(String(seedRecords.length))
    bumpMemoryDocRevInTx(prepare)
  })
  closeCoreDb(dbPath)

  const store = await MemoryStore.open(memDir)
  const coreDb = store.getCoreDb()
  const tombStore = new MemoryTombstoneStore(dbPath, coreDb)
  const view: MemoryView = { sessionId: sessId, workspaceId: wsId }

  try {
    coreDb.withImmediateTx((db, prepare) => {
      const seedBatch = Array.from({ length: 2_000 }, (_, i) => ({
        id: memoryId(`soak_tomb_${String(i)}`),
        text: `已遗忘长稳记录 ${String(i)}：旧网关 http://deprecated-${String(i)}.internal:9000`,
        scope: { kind: 'workspace' as const, workspaceId: wsId },
        category: 'user_fact' as const,
      }))
      tombStore.recordForgetInTx(db, prepare, seedBatch, 'soak-seed')
    })

    let seq = 0
    const runOneCycle = async (): Promise<void> => {
      for (let q = 0; q < 20; q += 1) {
        const query = q % 2 === 0
          ? 'Rust Tokio 运行时配置 禁止静默吞错'
          : 'WAL checkpointing sqlite-tuning bounded queue depth'
        const hits = await store.recall(query, view, undefined, 8)
        if (hits.length === 0) throw new Error('benchRound10: expected non-empty 10k recall hits')
      }
      for (let w = 0; w < 5; w += 1) {
        seq += 1
        await store.remember({
          scope: { kind: 'workspace', workspaceId: wsId },
          category: 'user_fact',
          kind: 'decision',
          text: `Opt R10 soak fact #${String(seq)}: pipeline_${String(seq)} deadline ${String(200 + seq)}ms.`,
          topic: `soak-topic-${String(seq % 10)}`,
          tags: ['soak-r10', `batch-${String(seq % 13)}`],
          source: { sessionId: sessId, seqs: [seq], detail: 'soak-r10', nature: 'reported' },
        }, view, undefined, { approval: 'direct' })
      }
      coreDb.withImmediateTx((db, prepare) => {
        for (let t = 0; t < 10; t += 1) {
          seq += 1
          const idx = (seq * 19) % 2_000
          tombStore.recordForgetInTx(db, prepare, [{
            id: memoryId(`soak_hot_tomb_${String(seq)}`),
            text: `已遗忘长稳记录 ${String(idx)}：旧网关 http://deprecated-${String(idx)}.internal:9000`,
            scope: { kind: 'workspace', workspaceId: wsId },
            category: 'user_fact',
          }], 'soak-forget')
        }
      })
      const blocked = tombStore.isTombstoned(
        '已遗忘长稳记录 42：旧网关 http://deprecated-42.internal:9000',
        { kind: 'workspace', workspaceId: wsId },
      )
      if (!blocked) throw new Error('benchRound10: tombstone failed to block resurrected fact')
    }

    await runOneCycle()
    const times: number[] = []
    for (let c = 0; c < 5; c += 1) {
      const t0 = performance.now()
      await runOneCycle()
      times.push(performance.now() - t0)
    }
    return times
  } finally {
    tombStore.close()
    store.close()
    closeCoreDb(dbPath)
  }
}

async function runKnowledge100MbSoak(workDir: string): Promise<{ readonly times: number[]; readonly fileBytes: number }> {
  const kbFile = join(workDir, 'soak-100mb.txt')
  const chunkLine = '2026-12-27T00:00:00Z [INFO] Avenlo 100MiB streaming endurance soak line with mixed ASCII and 中文日志内容验证。\n'
  const blockBuf = Buffer.from(chunkLine.repeat(8_192), 'utf8')
  const targetBytes = 100 * 1024 * 1024
  let totalBytes = 0
  const writeFh = await open(kbFile, 'w')
  try {
    while (totalBytes < targetBytes) {
      await writeFh.write(blockBuf, 0, blockBuf.byteLength, totalBytes)
      totalBytes += blockBuf.byteLength
    }
  } finally {
    await writeFh.close()
  }

  const runOnce = async (): Promise<void> => {
    const fh = await open(kbFile, 'r')
    try {
      const head = await slicePlainTextHandle(fh, totalBytes, 1, 100)
      if (head === null || head.endLine !== 100 || head.content.length === 0) {
        throw new Error('benchRound10: 100MiB head slice failed')
      }
      const mid = await slicePlainTextHandle(fh, totalBytes, 10_001, 10_100)
      if (mid === null || mid.endLine !== 10_100 || mid.content.length === 0) {
        throw new Error('benchRound10: 100MiB mid slice failed')
      }
    } finally {
      await fh.close()
    }
  }

  await runOnce()
  const times: number[] = []
  for (let c = 0; c < 5; c += 1) {
    const t0 = performance.now()
    await runOnce()
    times.push(performance.now() - t0)
  }
  return { times, fileBytes: totalBytes }
}

const PRUNE_SOAK_ROUNDS = 20

function runExplicitGc(): boolean {
  const maybeGc: unknown = Reflect.get(globalThis, 'gc')
  if (typeof maybeGc !== 'function') return false
  ;(maybeGc as () => void)()
  return true
}

async function runCompaction2kSoak(): Promise<{
  readonly times: number[]
  readonly heapDeltaBytes: number
  readonly startHeapMiB: number
  readonly endHeapMiB: number
  readonly startRssMiB: number
  readonly endRssMiB: number
  readonly gcExposed: boolean
  readonly pruneRounds: number
  readonly totalPruned: number
  readonly totalSpilled: number
  readonly totalCharsRemoved: number
}> {
  const sessCtx = new Context()
  await sessCtx.plugin(SessionStore)
  await sessCtx.plugin(MemorySessionDataService)
  await sessCtx.plugin(SessionProjectionRegistry)
  await sessCtx.plugin(TokenMeter)
  await sessCtx.plugin(ToolResultPruner, { spillDir: 'auto' })

  try {
    const session = await createDetachedSession(sessCtx, {
      id: brandString<SessionId>('bench-r10-soak-2k'),
    })
    session.append('request/header', {
      reason: 'initial',
      header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    })

    const anchorMessages: RequestMessage[] = []
    for (let task = 0; task < 20; task += 1) {
      session.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `长稳压测子任务 ${String(task)}：检查模块 packages/soak/mod-${String(task)}.ts 边界与性能。` }],
      }), { surfaceOp: 'append' })
      for (let step = 0; step < 50; step += 1) {
        const idx = task * 50 + step
        const callId = ToolCallId(`r10_tc_${String(idx)}`)
        const file = `packages/soak/mod-${String(idx % 8)}/file-${String(idx % 4)}.ts`
        const offset = (step % 25) * 10 + 1
        const limit = step === 49 ? 400 : 40
        session.append('step/start', { turn: task + 1, step: step + 1 })
        session.append('assistant/message', {
          turn: task + 1,
          step: step + 1,
          stream: [],
          message: {
            role: 'assistant',
            id: MessageId(`r10_asst_${String(idx)}`),
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
            content: [{
              type: 'tool-call',
              id: callId,
              name: 'read_file',
              arguments: JSON.stringify({ path: file, offset, limit }),
            }],
          },
        }, { surfaceOp: 'append' })
        const body = `// ${file} lines ${String(offset)}..${String(offset + limit - 1)}\n`.repeat(12)
        session.append('tool/result', {
          turn: task + 1,
          step: step + 1,
          message: {
            role: 'tool',
            id: MessageId(`r10_tool_${String(idx)}`),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: body }],
          },
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn: task + 1, step: step + 1 })
        if (idx < 300) {
          anchorMessages.push(deepFreeze({
            role: 'tool',
            id: MessageId(`r10_anc_${String(idx)}`),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{
              type: 'text',
              text: idx % 15 === 0
                ? `FAIL ${file}: TypeError\nFull output saved: /tmp/soak-${String(idx)}/err.txt`
                : `PASS ${file} (12/12). Full output saved: /tmp/soak-${String(idx)}/ok.txt`,
            }],
          }))
        }
      }
    }
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Finalize endurance soak summary.' }],
    }), { surfaceOp: 'append' })

    const surfaceCache = new WeakMap<Session, CachedSurfaceLayer1Snapshot>()
    const callIndexCache = new WeakMap<Session, SessionToolCallIndex>()
    const statsTracker = new BlockStatsTracker()
    const snapshot = getOrBuildLayer1Snapshot({
      session,
      surfaceSnapshotCache: surfaceCache,
      toolCallIndexCache: callIndexCache,
      statsTracker,
    })

    const initialReplacements = planStaleReadReplacements(snapshot, {
      minStaleReadChars: 200,
      protectRecentUserTurns: 1,
    })
    if (initialReplacements.length < 300) {
      throw new Error('benchRound10: expected >= 300 initial stale-read replacements')
    }

    const appendPruneBatch = (roundIdx: number): void => {
      const turn = 21 + roundIdx
      session.append('user/message', createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `Prune soak round ${String(roundIdx)}: trigger real spill and stale-read folding.` }],
      }), { surfaceOp: 'append' })
      // 4 oversized (>9,000 chars) unique read_file results to force budget pruning + disk spill.
      for (let i = 0; i < 4; i += 1) {
        const callId = ToolCallId(`r10_spill_r${String(roundIdx)}_${String(i)}`)
        const file = `packages/soak/spill-r${String(roundIdx)}-${String(i)}.log`
        session.append('step/start', { turn, step: i + 1 })
        session.append('assistant/message', {
          turn,
          step: i + 1,
          stream: [],
          message: {
            role: 'assistant',
            id: MessageId(`r10_spill_asst_r${String(roundIdx)}_${String(i)}`),
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
            content: [{
              type: 'tool-call',
              id: callId,
              name: 'read_file',
              arguments: JSON.stringify({ path: file, offset: 1, limit: 300 }),
            }],
          },
        }, { surfaceOp: 'append' })
        const body = `[round=${String(roundIdx)} file=${String(i)}] ${'x'.repeat(180)}\n`.repeat(52)
        session.append('tool/result', {
          turn,
          step: i + 1,
          message: {
            role: 'tool',
            id: MessageId(`r10_spill_tool_r${String(roundIdx)}_${String(i)}`),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: body }],
          },
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step: i + 1 })
      }
      // 2 overlapping read_file results on a shared file for rolling stale-read folding.
      for (let i = 0; i < 2; i += 1) {
        const step = 5 + i
        const callId = ToolCallId(`r10_stale_r${String(roundIdx)}_${String(i)}`)
        const file = 'packages/soak/mod-0/file-0.ts'
        session.append('step/start', { turn, step })
        session.append('assistant/message', {
          turn,
          step,
          stream: [],
          message: {
            role: 'assistant',
            id: MessageId(`r10_stale_asst_r${String(roundIdx)}_${String(i)}`),
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' },
            content: [{
              type: 'tool-call',
              id: callId,
              name: 'read_file',
              arguments: JSON.stringify({ path: file, offset: 1, limit: i === 0 ? 40 : 400 }),
            }],
          },
        }, { surfaceOp: 'append' })
        const body = `// stale soak round ${String(roundIdx)} pass ${String(i)} ${file}\n`.repeat(16)
        session.append('tool/result', {
          turn,
          step,
          message: {
            role: 'tool',
            id: MessageId(`r10_stale_tool_r${String(roundIdx)}_${String(i)}`),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: body }],
          },
        }, { surfaceOp: 'append' })
        session.append('step/end', { turn, step })
      }
    }

    const runCycle = (roundIdx: number): { pruned: number; spilled: number; charsRemoved: number } => {
      appendPruneBatch(roundIdx)
      const pruneResult = sessCtx.toolResultPruner.pruneSession(session)
      const spilled = pruneResult.pruned.filter(entry => entry.spillPath !== undefined).length
      if (pruneResult.pruned.length === 0 || pruneResult.charsRemoved <= 0 || spilled === 0) {
        throw new Error(
          `benchRound10: round ${String(roundIdx)} expected real prune+spill (pruned=${String(pruneResult.pruned.length)}, spilled=${String(spilled)}, charsRemoved=${String(pruneResult.charsRemoved)})`,
        )
      }
      const foldMeasurement = sessCtx.tokenMeter.measure(session)
      const proactive = selectProactiveFoldRange(session, foldMeasurement, {
        retainTokens: 1200,
        minSpanTokens: 400,
        minToolCalls: 2,
        retainRecentSubtasks: 2,
      })
      if (proactive === null) throw new Error('benchRound10: expected non-null selectProactiveFoldRange')
      selectMarathonPrefixFoldRange(session, foldMeasurement, {
        retainTokens: 1200,
        minSpanTokens: 400,
        minBatches: 4,
        retainRecentSteps: 2,
      })
      const anchors = extractStructuredAnchors(anchorMessages)
      const formatted = formatStructuredAnchors(anchors, 4000)
      if (formatted.length === 0) throw new Error('benchRound10: empty formatted anchors')
      return {
        pruned: pruneResult.pruned.length,
        spilled,
        charsRemoved: pruneResult.charsRemoved,
      }
    }

    // Warmup folds the initial 2,000-event seed stale reads and writes the first spill batch.
    runCycle(0)
    await sessCtx.toolResultPruner.flushPendingSpills()
    const gcBefore = runExplicitGc()
    const startMem = process.memoryUsage()
    const times: number[] = []
    let totalPruned = 0
    let totalSpilled = 0
    let totalCharsRemoved = 0
    for (let c = 1; c <= PRUNE_SOAK_ROUNDS; c += 1) {
      const t0 = performance.now()
      const stats = runCycle(c)
      times.push(performance.now() - t0)
      totalPruned += stats.pruned
      totalSpilled += stats.spilled
      totalCharsRemoved += stats.charsRemoved
    }
    await sessCtx.toolResultPruner.flushPendingSpills()
    const gcAfter = runExplicitGc()
    const endMem = process.memoryUsage()
    const heapDeltaBytes = endMem.heapUsed - startMem.heapUsed
    return {
      times,
      heapDeltaBytes,
      startHeapMiB: Number((startMem.heapUsed / (1024 * 1024)).toFixed(2)),
      endHeapMiB: Number((endMem.heapUsed / (1024 * 1024)).toFixed(2)),
      startRssMiB: Number((startMem.rss / (1024 * 1024)).toFixed(2)),
      endRssMiB: Number((endMem.rss / (1024 * 1024)).toFixed(2)),
      gcExposed: gcBefore && gcAfter,
      pruneRounds: PRUNE_SOAK_ROUNDS,
      totalPruned,
      totalSpilled,
      totalCharsRemoved,
    }
  } finally {
    await sessCtx.fiber.dispose()
  }
}

function measureFinalBundleAudit(): { readonly targetGzipBytes: number; readonly note: string } {
  const targetPkgs = ['ui-avenlo-graph', 'ui-avenlo-memory', 'ui-avenlo-knowledge', 'ui-avenlo-kit'] as const
  const allPkgs = [
    'ui-avenlo-brand',
    'ui-avenlo-explain',
    'ui-avenlo-graph',
    'ui-avenlo-kit',
    'ui-avenlo-knowledge',
    'ui-avenlo-memory',
    'ui-avenlo-observation',
    'ui-avenlo-pet',
    'ui-avenlo-support',
  ] as const

  let targetRaw = 0
  let targetGzip = 0
  let invalidChunks = 0
  for (const pkg of targetPkgs) {
    const buf = readFileSync(join(DSH_ROOT, 'packages', 'client', pkg, 'lib', 'client.js'))
    targetRaw += buf.byteLength
    targetGzip += gzipSync(buf, { level: 6 }).byteLength
  }
  const auditLibDirs = [
    ...allPkgs.map(pkg => join(DSH_ROOT, 'packages', 'client', pkg, 'lib')),
    join(DSH_ROOT, 'packages', 'avenlo', 'voice', 'lib'),
  ]
  for (const libDir of auditLibDirs) {
    for (const fileName of readdirSync(libDir)) {
      if (!fileName.endsWith('.js')) continue
      if (fileName !== 'index.js' && !ALLOWED_CLIENT_CHUNK_RE.test(fileName)) {
        invalidChunks += 1
      }
    }
  }
  const katexRuntimeBytes = statSync(
    join(DSH_ROOT, 'packages', 'client', 'ui-avenlo-kit', 'lib', 'client.katex-runtime.js'),
  ).size
  if (invalidChunks > 0) {
    throw new Error(`benchRound10: found ${String(invalidChunks)} non-client JS chunk file(s)`)
  }
  return {
    targetGzipBytes: targetGzip,
    note: `4-target initial entry raw=${String(targetRaw)}B gz=${String(targetGzip)}B; katex-runtime=${String(katexRuntimeBytes)}B; invalidChunks=${String(invalidChunks)}`,
  }
}

/**
 * Execute Opt Round 10 full-stack endurance soak (10k-memory SQLite, 100 MiB streaming knowledge,
 * 2,000-event compaction/pruner, heap delta residency, and final client bundle audit).
 * @param summarize - Shared statistical summary formatter supplied by `bench-avenlo-opt.ts`.
 * @returns Array of 5 Opt Round 10 endurance & final release metrics.
 */
export async function benchRound10(summarize: SummarizeMetricFn): Promise<MetricSummary[]> {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-bench-r10-'))
  const wsId = brandString<WorkspaceId>('bench-r10-workspace')
  const sessId = brandString<SessionId>('bench-r10-session')
  try {
    const memTimes = await runMemory10kSoak(workDir, wsId, sessId)
    const kb = await runKnowledge100MbSoak(workDir)
    const comp = await runCompaction2kSoak()
    const bundle = measureFinalBundleAudit()
    return [
      summarize(
        'r10.soak_memory_10k_cycle_ms',
        'ms',
        memTimes,
        '10,000-record single-DB SQLite MemoryStore+MemoryTombstoneStore soak cycle (20 bilingual recalls + 5 writes + 10 tombstone forgets + 0 resurrection)',
      ),
      summarize(
        'r10.soak_knowledge_100mb_stream_slice_ms',
        'ms',
        kb.times,
        `100 MiB (${String(kb.fileBytes)} B) UTF-8 file streaming slicePlainTextHandle head(1..100) + mid(10001..10100)`,
      ),
      summarize(
        'r10.soak_compaction_2k_events_ms',
        'ms',
        comp.times,
        `2,000-event+ Session soak over ${String(comp.pruneRounds)} rolling pruneSession()+spill rounds (pruned=${String(comp.totalPruned)}, spilled=${String(comp.totalSpilled)}, charsRemoved=${String(comp.totalCharsRemoved)}, AgentFold+anchors)`,
      ),
      summarize(
        'r10.soak_heap_used_delta_bytes',
        'bytes',
        [comp.heapDeltaBytes],
        `Signed V8 heapUsed delta across ${String(comp.pruneRounds)} real pruneSession()+spill rounds (gcExposed=${String(comp.gcExposed)}, start=${String(comp.startHeapMiB)}MiB, end=${String(comp.endHeapMiB)}MiB, rssStart=${String(comp.startRssMiB)}MiB, rssEnd=${String(comp.endRssMiB)}MiB)`,
      ),
      summarize(
        'r10.final_bundle_initial_entry_gzip_bytes',
        'bytes',
        [bundle.targetGzipBytes],
        bundle.note,
      ),
    ]
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
