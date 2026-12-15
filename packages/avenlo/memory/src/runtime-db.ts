/**
 * 可随时删除一键重建的 `node:sqlite` WAL 派生运行时内核（memory-index.sqlite）：
 * - 缓存 `bm25.ts` 完整加权分词（绝不用丢失中文双字词与 `=>/::/∫` 的原生 FTS5）；
 * - 二进制 `Float32Array` BLOB 复合主键向量缓存 `(card_id, model_fingerprint)` + 批量加载；
 * - HippoRAG 2 无损原文–轻量实体二分图与有界 2-hop Personalized PageRank（PPR）；
 * - 确定性唯一工程槽位表 `temporal_slots` + 双窗口循环震荡侦测 + `card_entity_refs` 失效反链；
 * - 跨进程巩固租约 `consolidation_leases`（带单调 `fencing_token` 防慢 LLM 僵尸写）；
 * - 子代理提案箱 `subagent_proposals` 与 Sleep-Time 模型别名索引 `model_index`。
 *
 * 所有 SQLite 操作复用按规范路径键控的有界持久句柄池（LRU 上限 8 + `unref` 空闲自动关闭 + `closeRuntimeDb` / `close()` 同步释放）
 * 与每句柄预编译 `StatementSync` 缓存，同时通过 `statSync` 文件身份校验防外部删库/替换导致写脏句柄；
 * 既彻底消除每次 `withDb` 重开连接与重编译 SQL 的开销，又满足 Windows 下零残留 `EBUSY` 文件锁与跨进程 `WAL + busy_timeout=5000` 并发安全。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { prepareBM25Tokens } from './bm25.ts'
import { isProjectMemoryText, isStudyMemoryText } from './confirmation-policy.ts'
import { memoryId, parseBeliefState } from './durable.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { scopeKeyOf } from './ops-log.ts'
import type { MemoryBeliefState, MemoryId, MemoryIndexEntry, MemoryRecord, MemoryTrustTier } from './types.ts'
import { isRecordValidAtTime } from './validity.ts'
import { VectorCache, type VectorCacheLike } from './vector-cache.ts'
export { isRecordValidAtTime } from './validity.ts'

/** 单次 2-hop 冲突传播标疑卡片最大返回上限，防止误伤雪崩。 */
export const MAX_STALE_SUSPECT_CLOSURE = 32
/** 2-hop 冲突传播与二分图扩展允许穿过的单实体最大邻接度（过滤超高频超级实体节点）。 */
const MAX_STALE_PROPAGATION_ENTITY_DEGREE = 48

/** `expandWithBipartitePPR` 可选双时态过滤选项：在游走前剪除未生效或已失效节点及其边。 */
export interface BipartitePprTemporalFilter {
  /** 可选记录级时态有效判定谓词；返回 `false` 的节点及其边将在游走前被剪除。 */
  readonly isRecordValidAt?: (cardId: string) => boolean
  /** 可选时态有效卡片 ID 集合；不在集合内的节点及其边将在游走前被剪除。 */
  readonly validIds?: ReadonlySet<string>
  /** 可选记录双时态映射，结合 `nowMs` 自动剪除 `validFrom > nowMs` 或 `validTo <= nowMs` 的节点。 */
  readonly recordsById?: ReadonlyMap<string, Pick<MemoryRecord, 'validFrom' | 'validTo'>>
  /** 可选双时态判定时刻（Unix 毫秒），默认 `Date.now()`。 */
  readonly nowMs?: number
}

function readStringColumn(row: unknown, key: string): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const value: unknown = Reflect.get(row, key)
  return typeof value === 'string' ? value : undefined
}

function isTechOrPortEntityKey(key: string): boolean {
  return key.startsWith('tech:') || key.startsWith('port:')
}

function entityKeysForRecord(
  row: Pick<MemoryRecord, 'text' | 'topic' | 'tags' | 'globs'>,
): string[] {
  return extractEntityKeys({
    text: row.text,
    ...(row.topic === undefined ? {} : { topic: row.topic }),
    ...(row.tags === undefined ? {} : { tags: row.tags }),
    ...(row.globs === undefined ? {} : { globs: row.globs }),
  })
}

function isStaleSuspectTargetKind(kind: MemoryRecord['kind']): boolean {
  return kind === 'pitfall' || kind === 'convention' || kind === 'experience'
}

/** 子代理通过 Outbox 提交至主会话待仲裁的记忆提案持久化记录。 */
export interface SubagentProposalRecord {
  readonly proposalId: string
  readonly rootSessionId: string
  readonly subagentSessionId: string
  readonly workspaceId?: string
  readonly baseCommitSeq: number
  readonly trustTier: MemoryTrustTier
  readonly tainted: boolean
  readonly status: 'pending' | 'settled' | 'abstained' | 'rejected'
  readonly payloadJson: string
  readonly createdAt: string
}

/** 跨进程记忆后台巩固租约凭证，携带单调防僵尸写 fencing token。 */
export interface ConsolidationLeaseReceipt {
  readonly scopeKey: string
  readonly fencingToken: number
  readonly ownerId: string
  readonly expiresAtMs: number
}

const RUNTIME_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS card_tokens (
  card_id TEXT PRIMARY KEY,
  revision_hash TEXT NOT NULL,
  tokens_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_vectors (
  card_id TEXT NOT NULL,
  revision_hash TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (card_id, model_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_node_vectors_fp ON node_vectors(model_fingerprint);
CREATE TABLE IF NOT EXISTS entities (
  eid TEXT PRIMARY KEY,
  canonical_key TEXT NOT NULL,
  scope_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS entity_aliases (
  alias_norm TEXT NOT NULL,
  eid TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY (alias_norm, eid)
);
CREATE TABLE IF NOT EXISTS card_entity_edges (
  card_id TEXT NOT NULL,
  eid TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (card_id, eid)
);
CREATE INDEX IF NOT EXISTS idx_card_entity_eid ON card_entity_edges(eid);
CREATE TABLE IF NOT EXISTS temporal_slots (
  scope_key TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  active_card_id TEXT NOT NULL,
  max_serial INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, slot_key)
);
CREATE TABLE IF NOT EXISTS slot_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  value_hash TEXT NOT NULL,
  at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slot_history_lookup ON slot_history(scope_key, slot_key, id DESC);
CREATE TABLE IF NOT EXISTS card_entity_refs (
  card_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  PRIMARY KEY (card_id, scope_key, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_card_entity_refs_lookup ON card_entity_refs(scope_key, entity_key);
CREATE TABLE IF NOT EXISTS retrieval_stats (
  card_id TEXT PRIMARY KEY,
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  last_retrieved_at TEXT NOT NULL,
  utility_score REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS consolidation_leases (
  scope_key TEXT PRIMARY KEY,
  fencing_token INTEGER NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subagent_proposals (
  proposal_id TEXT PRIMARY KEY,
  root_session_id TEXT NOT NULL,
  subagent_session_id TEXT NOT NULL,
  workspace_id TEXT,
  base_commit_seq INTEGER NOT NULL,
  trust_tier TEXT NOT NULL,
  tainted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subagent_proposals_root ON subagent_proposals(root_session_id, status);
CREATE TABLE IF NOT EXISTS model_index (
  card_id TEXT PRIMARY KEY,
  revision_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  enriched_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS belief_states (
  card_id TEXT PRIMARY KEY,
  belief_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

function hashString(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function encodeFloat32(vector: readonly number[]): Uint8Array {
  const arr = new Float32Array(vector)
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
}

function decodeFloat32(blob: unknown, expectedDims: number): number[] | undefined {
  if (!(blob instanceof Uint8Array)) return undefined
  if (expectedDims <= 0 || blob.byteLength !== expectedDims * 4) return undefined
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  const f32 = new Float32Array(copy.buffer)
  const values = Array.from(f32)
  if (!values.every(Number.isFinite) || !values.some(value => value !== 0)) return undefined
  return values
}

function revisionHashOf(record: Pick<MemoryRecord, 'text' | 'domain' | 'kind' | 'topic' | 'tags' | 'globs' | 'mastery'>): string {
  return createHash('sha256')
    .update(JSON.stringify({
      text: record.text,
      domain: record.domain ?? null,
      kind: record.kind ?? null,
      topic: record.topic ?? null,
      tags: record.tags ?? [],
      globs: record.globs ?? [],
      mastery: record.mastery ?? 'active',
    }), 'utf8')
    .digest('hex')
    .slice(0, 24)
}

/**
 * 内存有界 2-hop 二分图 Personalized PageRank（HippoRAG 2 无损原文节点 + 轻量实体节点）。
 * @param seedCardWeights - 初始种子记忆卡 ID 到先验权重的映射。
 * @param cardToEntities - 记忆卡 ID 到关联实体键列表的邻接表。
 * @param entityToCards - 实体键到关联记忆卡 ID 列表的反向邻接表。
 * @param options - 阻尼系数、迭代轮数、最小得分阈值及卡片有效性过滤回调。
 * @returns 达到阈值的扩散记忆卡 ID 到 PPR 得分的映射。
 */
export function runBipartitePPR(
  seedCardWeights: ReadonlyMap<string, number>,
  cardToEntities: ReadonlyMap<string, readonly string[]>,
  entityToCards: ReadonlyMap<string, readonly string[]>,
  options?: {
    readonly alpha?: number
    readonly iterations?: number
    readonly minScore?: number
    readonly isCardValid?: (cardId: string) => boolean
  },
): Map<string, number> {
  const scores = new Map<string, number>()
  if (seedCardWeights.size === 0) return scores
  const alpha = options?.alpha ?? 0.55
  const iterations = Math.max(1, Math.min(4, options?.iterations ?? 2))
  const minScore = options?.minScore ?? 0.005
  const isCardValid = options?.isCardValid
  const validityMemo = isCardValid === undefined ? undefined : new Map<string, boolean>()
  const filteredNeighborsCache = isCardValid === undefined ? undefined : new Map<string, readonly string[]>()
  const checkValid = (cardId: string): boolean => {
    if (isCardValid === undefined || validityMemo === undefined) return true
    const cached = validityMemo.get(cardId)
    if (cached !== undefined) return cached
    const valid = isCardValid(cardId)
    validityMemo.set(cardId, valid)
    return valid
  }

  let totalSeed = 0
  for (const [cardId, weight] of seedCardWeights.entries()) {
    if (checkValid(cardId)) totalSeed += Math.max(0, weight)
  }
  if (totalSeed <= 0) return scores

  const normalizedSeeds = new Map<string, number>()
  for (const [cardId, weight] of seedCardWeights.entries()) {
    if (!checkValid(cardId)) continue
    const w = Math.max(0, weight) / totalSeed
    normalizedSeeds.set(cardId, w)
    scores.set(cardId, w)
  }

  for (let step = 0; step < iterations; step += 1) {
    const entityMass = new Map<string, number>()
    for (const [cardId, mass] of scores.entries()) {
      const ents = cardToEntities.get(cardId)
      if (!ents || ents.length === 0) continue
      const share = mass / ents.length
      for (const eid of ents) {
        entityMass.set(eid, (entityMass.get(eid) ?? 0) + share)
      }
    }
    const nextScores = new Map<string, number>()
    for (const [cardId, seedW] of normalizedSeeds.entries()) {
      nextScores.set(cardId, alpha * seedW)
    }
    for (const [eid, eMass] of entityMass.entries()) {
      let neighbors: readonly string[] | undefined
      if (filteredNeighborsCache === undefined) {
        neighbors = entityToCards.get(eid)
      } else {
        neighbors = filteredNeighborsCache.get(eid)
        if (neighbors === undefined) {
          const raw = entityToCards.get(eid)
          neighbors = raw === undefined ? [] : raw.filter(checkValid)
          filteredNeighborsCache.set(eid, neighbors)
        }
      }
      if (!neighbors || neighbors.length === 0) continue
      // 抑制超高频超级实体节点的发散噪声（反 GraphRAG-FI 噪声子图）
      if (neighbors.length > 48) continue
      const share = ((1 - alpha) * eMass) / neighbors.length
      for (const cardId of neighbors) {
        nextScores.set(cardId, (nextScores.get(cardId) ?? 0) + share)
      }
    }
    scores.clear()
    for (const [cardId, value] of nextScores.entries()) {
      if (value >= minScore || normalizedSeeds.has(cardId)) {
        scores.set(cardId, value)
      }
    }
  }
  return scores
}

/** 持久 SQLite 运行时连接池允许同时保持打开的最大句柄数（超出按 LRU 淘汰并同步关闭）。 */
export const MAX_OPEN_RUNTIME_DB_HANDLES = 8
/** 单个池化运行时 SQLite 句柄的默认空闲自动关闭阈值（毫秒，`unref` 不阻塞进程退出）。 */
export const DEFAULT_RUNTIME_DB_IDLE_CLOSE_MS = 15_000
/** 单个打开句柄最多缓存的预编译 `StatementSync` 条目数（有界 LRU，避免动态 `IN (...)` 膨胀）。 */
const MAX_CACHED_STATEMENTS_PER_HANDLE = 64

/** `MemoryRuntimeDb` 持久句柄池与预编译语句缓存的只读运行统计快照。 */
export interface RuntimeDbPoolStats {
  readonly openHandles: number
  readonly maxOpenHandles: number
  readonly totalOpens: number
  readonly handleHits: number
  readonly handleMisses: number
  readonly statementCacheHits: number
  readonly statementCacheMisses: number
  readonly cachedStatements: number
  readonly explicitCloses: number
  readonly lruEvictions: number
  readonly idleEvictions: number
  readonly identityEvictions: number
}

interface FileIdentity {
  readonly dev: bigint
  readonly ino: bigint
  readonly birthtimeNs: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
}

interface PooledRuntimeDbHandle {
  readonly key: string
  readonly filePath: string
  readonly db: DatabaseSync
  readonly readOnly: boolean
  readonly statements: Map<string, StatementSync>
  identity: FileIdentity
  idleTimer: ReturnType<typeof setTimeout> | undefined
  idleCloseMs: number
}

type HandleDisposeReason = 'explicit' | 'lru' | 'idle' | 'identity' | 'upgrade' | 'error'

const runtimeDbHandlePool = new Map<string, PooledRuntimeDbHandle>()
const runtimeDbPoolCounters = {
  totalOpens: 0,
  handleHits: 0,
  handleMisses: 0,
  statementCacheHits: 0,
  statementCacheMisses: 0,
  explicitCloses: 0,
  lruEvictions: 0,
  idleEvictions: 0,
  identityEvictions: 0,
}

let exitHookRegistered = false

function canonicalDbPoolKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function readFileIdentity(filePath: string): FileIdentity | undefined {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return undefined
    return {
      dev: st.dev,
      ino: st.ino,
      birthtimeNs: st.birthtimeNs,
      size: st.size,
      mtimeNs: st.mtimeNs,
    }
  } catch {
    return undefined
  }
}

function fileIdentityEquals(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.birthtimeNs === b.birthtimeNs
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
}

function refreshHandleIdentity(handle: PooledRuntimeDbHandle): void {
  handle.identity = readFileIdentity(handle.filePath) ?? handle.identity
}

function clearIdleTimer(handle: PooledRuntimeDbHandle): void {
  if (handle.idleTimer !== undefined) {
    clearTimeout(handle.idleTimer)
    handle.idleTimer = undefined
  }
}

function disposePooledHandle(handle: PooledRuntimeDbHandle, reason: HandleDisposeReason): void {
  clearIdleTimer(handle)
  if (runtimeDbHandlePool.get(handle.key) === handle) {
    runtimeDbHandlePool.delete(handle.key)
  }
  handle.statements.clear()
  try {
    handle.db.close()
  } catch {
    /* Ignore SQLite close errors during pool teardown/eviction. */
  }
  if (reason === 'explicit') runtimeDbPoolCounters.explicitCloses += 1
  else if (reason === 'lru') runtimeDbPoolCounters.lruEvictions += 1
  else if (reason === 'idle') runtimeDbPoolCounters.idleEvictions += 1
  else if (reason === 'identity') runtimeDbPoolCounters.identityEvictions += 1
}

function scheduleIdleClose(handle: PooledRuntimeDbHandle, idleCloseMs: number): void {
  clearIdleTimer(handle)
  const boundedMs = Math.max(10, Math.trunc(idleCloseMs))
  handle.idleCloseMs = boundedMs
  const timer = setTimeout(() => {
    if (runtimeDbHandlePool.get(handle.key) === handle) {
      disposePooledHandle(handle, 'idle')
    }
  }, boundedMs)
  timer.unref()
  handle.idleTimer = timer
}

function ensureExitCleanupHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    closeAllRuntimeDbs()
  })
}

function prepareCached(handle: PooledRuntimeDbHandle, sql: string): StatementSync {
  const existing = handle.statements.get(sql)
  if (existing !== undefined) {
    handle.statements.delete(sql)
    handle.statements.set(sql, existing)
    runtimeDbPoolCounters.statementCacheHits += 1
    return existing
  }
  const compiled = handle.db.prepare(sql)
  runtimeDbPoolCounters.statementCacheMisses += 1
  while (handle.statements.size >= MAX_CACHED_STATEMENTS_PER_HANDLE) {
    const oldestSql = handle.statements.keys().next().value
    if (oldestSql === undefined) break
    handle.statements.delete(oldestSql)
  }
  handle.statements.set(sql, compiled)
  return compiled
}

function evictPooledHandleIfMissing(filePath: string): boolean {
  const key = canonicalDbPoolKey(filePath)
  const existing = runtimeDbHandlePool.get(key)
  const identity = readFileIdentity(filePath)
  if (identity === undefined) {
    if (existing !== undefined) {
      disposePooledHandle(existing, 'identity')
    }
    return false
  }
  if (existing !== undefined && !fileIdentityEquals(existing.identity, identity)) {
    disposePooledHandle(existing, 'identity')
  }
  return true
}

function openFreshPooledHandle(
  key: string,
  filePath: string,
  mode: 'readonly' | 'write-existing' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
): PooledRuntimeDbHandle | undefined {
  let db: DatabaseSync | undefined
  try {
    if (mode === 'readonly') {
      db = new DatabaseSync(filePath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA temp_store = MEMORY')
    } else {
      if (mode === 'write-create') {
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
      }
      db = new DatabaseSync(filePath)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA temp_store = MEMORY')
      try {
        db.exec('PRAGMA journal_mode = WAL')
      } catch {
        // 网络盘等不支持 WAL 的环境自动回退回滚日志。
      }
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec(RUNTIME_SCHEMA_SQL)
    }
    const identity = readFileIdentity(filePath)
    if (identity === undefined) {
      onError?.(new Error(`memory-runtime-db: unable to stat opened SQLite database at ${filePath}`))
      try { db.close() } catch { /* ignore */ }
      return undefined
    }
    while (runtimeDbHandlePool.size >= MAX_OPEN_RUNTIME_DB_HANDLES) {
      const oldestKey = runtimeDbHandlePool.keys().next().value
      if (oldestKey === undefined) break
      const oldest = runtimeDbHandlePool.get(oldestKey)
      if (oldest === undefined) {
        runtimeDbHandlePool.delete(oldestKey)
        continue
      }
      disposePooledHandle(oldest, 'lru')
    }
    ensureExitCleanupHook()
    const handle: PooledRuntimeDbHandle = {
      key,
      filePath,
      db,
      readOnly: mode === 'readonly',
      statements: new Map(),
      identity,
      idleTimer: undefined,
      idleCloseMs,
    }
    runtimeDbPoolCounters.handleMisses += 1
    runtimeDbPoolCounters.totalOpens += 1
    runtimeDbHandlePool.set(key, handle)
    scheduleIdleClose(handle, idleCloseMs)
    return handle
  } catch (error) {
    onError?.(error)
    if (db !== undefined) {
      try { db.close() } catch { /* ignore */ }
    }
    return undefined
  }
}

function acquirePooledHandle(
  filePath: string,
  mode: 'readonly' | 'write-existing' | 'write-create',
  idleCloseMs: number,
  onError?: (error: unknown) => void,
): PooledRuntimeDbHandle | undefined {
  const resolvedPath = resolve(filePath)
  const key = canonicalDbPoolKey(resolvedPath)
  const currentIdentity = readFileIdentity(resolvedPath)
  const existing = runtimeDbHandlePool.get(key)
  if (existing !== undefined) {
    if (currentIdentity === undefined || !fileIdentityEquals(existing.identity, currentIdentity)) {
      disposePooledHandle(existing, 'identity')
    } else if (mode !== 'readonly' && existing.readOnly) {
      disposePooledHandle(existing, 'upgrade')
    } else {
      runtimeDbHandlePool.delete(key)
      runtimeDbHandlePool.set(key, existing)
      runtimeDbPoolCounters.handleHits += 1
      scheduleIdleClose(existing, idleCloseMs)
      return existing
    }
  }
  if (mode !== 'write-create' && currentIdentity === undefined) {
    return undefined
  }
  return openFreshPooledHandle(key, resolvedPath, mode, idleCloseMs, onError)
}

/**
 * 同步关闭并移出指定路径对应的持久 SQLite 运行时句柄（支持传入 `memory-index.sqlite` 文件路径或其所属记忆目录），
 * 立即释放 Windows 文件锁与预编译语句缓存。
 * @param dbPathOrDirectory - `memory-index.sqlite` 路径或其所在的记忆目录路径。
 * @returns 是否命中并关闭了一个已打开的池化句柄。
 */
export function closeRuntimeDb(dbPathOrDirectory: string): boolean {
  const directKey = canonicalDbPoolKey(dbPathOrDirectory)
  const directHandle = runtimeDbHandlePool.get(directKey)
  if (directHandle !== undefined) {
    disposePooledHandle(directHandle, 'explicit')
    return true
  }
  const nestedKey = canonicalDbPoolKey(join(dbPathOrDirectory, 'memory-index.sqlite'))
  if (nestedKey !== directKey) {
    const nestedHandle = runtimeDbHandlePool.get(nestedKey)
    if (nestedHandle !== undefined) {
      disposePooledHandle(nestedHandle, 'explicit')
      return true
    }
  }
  return false
}

/**
 * 同步关闭当前进程句柄池内全部打开的 SQLite 运行时句柄并清空预编译语句缓存。
 * @returns 本次关闭的句柄数量。
 */
export function closeAllRuntimeDbs(): number {
  const entries = [...runtimeDbHandlePool.values()]
  for (const handle of entries) {
    disposePooledHandle(handle, 'explicit')
  }
  return entries.length
}

/**
 * 读取进程级 `MemoryRuntimeDb` 持久句柄池与预编译语句缓存的只读运行指标快照。
 * @returns 当前打开句柄数、命中/未命中次数、淘汰统计与已缓存语句数。
 */
export function getRuntimeDbPoolStats(): RuntimeDbPoolStats {
  let cachedStatements = 0
  for (const handle of runtimeDbHandlePool.values()) {
    cachedStatements += handle.statements.size
  }
  return {
    openHandles: runtimeDbHandlePool.size,
    maxOpenHandles: MAX_OPEN_RUNTIME_DB_HANDLES,
    totalOpens: runtimeDbPoolCounters.totalOpens,
    handleHits: runtimeDbPoolCounters.handleHits,
    handleMisses: runtimeDbPoolCounters.handleMisses,
    statementCacheHits: runtimeDbPoolCounters.statementCacheHits,
    statementCacheMisses: runtimeDbPoolCounters.statementCacheMisses,
    cachedStatements,
    explicitCloses: runtimeDbPoolCounters.explicitCloses,
    lruEvictions: runtimeDbPoolCounters.lruEvictions,
    idleEvictions: runtimeDbPoolCounters.idleEvictions,
    identityEvictions: runtimeDbPoolCounters.identityEvictions,
  }
}

/** 持久化写失败诊断快照（用于追踪磁盘满、只读权限或 SQLite 异常并触发上层脏队列重试）。 */
export interface RuntimeDbPersistenceError {
  readonly operation: string
  readonly message: string
  readonly at: string
}

/** 可删重建的 `node:sqlite` WAL 记忆运行时派生内核。 */
export class MemoryRuntimeDb {
  private readonly dbPath: string
  private readonly idleCloseMs: number
  private closed = false
  private graphCache: { cardToEntities: Map<string, string[]>; entityToCards: Map<string, string[]> } | undefined
  private lastPersistenceError: RuntimeDbPersistenceError | undefined
  private persistenceFailureCount = 0

  constructor(directory: string, options?: { readonly idleCloseMs?: number }) {
    this.dbPath = resolve(join(directory, 'memory-index.sqlite'))
    const requestedIdleMs = options?.idleCloseMs
    this.idleCloseMs = requestedIdleMs !== undefined && Number.isFinite(requestedIdleMs) && requestedIdleMs >= 10
      ? Math.trunc(requestedIdleMs)
      : DEFAULT_RUNTIME_DB_IDLE_CLOSE_MS
  }

  private recordPersistenceError(operation: string, error: unknown): void {
    this.persistenceFailureCount += 1
    this.lastPersistenceError = {
      operation,
      message: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    }
  }

  /**
   * 返回最近一次 SQLite 持久化写失败诊断信息（无失败时返回 `undefined`）。
   * @returns 最近一次持久化错误快照，无记录时返回 `undefined`。
   */
  getLastPersistenceError(): RuntimeDbPersistenceError | undefined {
    return this.lastPersistenceError
  }

  /**
   * 返回本实例累计观察到的 SQLite 持久化写失败次数。
   * @returns 累计持久化写失败次数。
   */
  getPersistenceFailureCount(): number {
    return this.persistenceFailureCount
  }

  /** 清除最近一次持久化错误快照（累计失败次数单调保留供诊断）。 */
  clearLastPersistenceError(): void {
    this.lastPersistenceError = undefined
  }

  /**
   * 返回当前 `MemoryRuntimeDb` 实例是否已被不可逆关闭。
   * @returns 已关闭时返回 `true`。
   */
  isClosed(): boolean {
    return this.closed
  }

  private withDb<T>(
    mode: 'readonly' | 'write-existing' | 'write-create',
    fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
    operation = 'sqlite_op',
  ): T | undefined {
    if (this.closed) return undefined
    let handle: PooledRuntimeDbHandle | undefined
    const openFailure: { hasError: boolean; error?: unknown } = { hasError: false }
    try {
      handle = acquirePooledHandle(this.dbPath, mode, this.idleCloseMs, (err) => {
        openFailure.hasError = true
        openFailure.error = err
      })
      if (handle === undefined) {
        if (openFailure.hasError && mode !== 'readonly') {
          this.recordPersistenceError(operation, openFailure.error)
        }
        return undefined
      }
      const activeHandle = handle
      const result = fn(activeHandle.db, sql => prepareCached(activeHandle, sql))
      if (mode !== 'readonly') {
        refreshHandleIdentity(activeHandle)
      }
      if (this.isClosed()) {
        if (runtimeDbHandlePool.get(activeHandle.key) === activeHandle) {
          disposePooledHandle(activeHandle, 'explicit')
        }
      } else if (runtimeDbHandlePool.get(activeHandle.key) === activeHandle) {
        scheduleIdleClose(activeHandle, this.idleCloseMs)
      }
      return result
    } catch (error) {
      if (mode !== 'readonly') {
        this.recordPersistenceError(operation, error)
      }
      if (handle !== undefined && runtimeDbHandlePool.get(handle.key) === handle) {
        disposePooledHandle(handle, 'error')
      }
      return undefined
    }
  }

  /**
   * 执行 WAL 检查点并同步刷新池化句柄文件身份，避免本进程写入后被后续池查询误淘汰。
   * @param mode - SQLite `PRAGMA wal_checkpoint` 模式，默认为 `PASSIVE`。
   * @returns 检查点执行成功时返回 `true`。
   */
  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): boolean {
    if (this.closed) return false
    return this.withDb('write-existing', (db) => {
      db.exec(`PRAGMA wal_checkpoint(${mode})`)
      return true
    }, 'checkpointWal') ?? false
  }

  private withReadOrRecover<T>(
    allowRecovery: boolean,
    fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
  ): T | undefined {
    if (this.closed) return undefined
    const first = this.withDb('readonly', fn)
    if (this.isClosed()) return undefined
    if (first !== undefined || !allowRecovery || !existsSync(this.dbPath)) return first
    // 非只读写路径遇到异常退出的脏 WAL（缺 -shm / SQLITE_READONLY_RECOVERY）时，允许以既有库读写打开触发 SQLite WAL 自动恢复。
    return this.withDb('write-existing', fn)
  }

  /**
   * 检查底层 SQLite 派生库是否缺失或处于空表冷启动态（用于删库后自动一键重建）。
   * @returns 需要重建派生表索引时返回 `true`。
   */
  needsRebuild(): boolean {
    if (this.closed) return false
    if (!evictPooledHandleIfMissing(this.dbPath)) return true
    const count = this.withDb('readonly', (_db, prepare) => {
      const row = prepare('SELECT COUNT(*) AS cnt FROM card_tokens').get() as { cnt?: number } | undefined
      return typeof row?.cnt === 'number' ? row.cnt : 0
    })
    return count === undefined || count === 0
  }

  /** 主动失效内存二分图邻接缓存（供跨进程水位线同步后强制重读）。 */
  invalidateGraphCache(): void {
    this.graphCache = undefined
  }

  /**
   * 区分“库未建/无值（返回 0）”与“只读打开脏 WAL 失败（返回 undefined）”的跨进程水位线读取。
   * @param allowRecovery - 只读打开脏 WAL 失败时是否允许以现有库读写模式触发自动恢复。
   * @returns 读取到的 `commit_seq`；只读恢复受阻时返回 `undefined`。
   */
  tryGetMetaCommitSeq(allowRecovery = false): number | undefined {
    if (this.closed) return undefined
    if (!evictPooledHandleIfMissing(this.dbPath)) return 0
    return this.withReadOrRecover(allowRecovery, (_db, prepare) => {
      const row = prepare("SELECT value FROM meta WHERE key = 'commit_seq'").get() as { value?: string } | undefined
      const parsed = row?.value !== undefined ? Number.parseInt(row.value, 10) : 0
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
    })
  }

  /**
   * 读取跨进程持久化的单调水位线 `meta.commit_seq`（严格只读，零磁盘写入）。
   * @returns 当前提交水位线序号，未初始化或读取失败时返回 `0`。
   */
  getMetaCommitSeq(): number {
    return this.tryGetMetaCommitSeq(false) ?? 0
  }

  /**
   * 区分“库未建/空表（返回空串）”与“只读打开脏 WAL 失败（返回 undefined）”的模型别名版本指纹读取。
   * @param allowRecovery - 只读打开脏 WAL 失败时是否允许以现有库读写模式触发自动恢复。
   * @returns 形如 `<updated_at>:<count>` 的版本指纹；只读受阻时返回 `undefined`。
   */
  tryGetModelIndexRevision(allowRecovery = false): string | undefined {
    if (this.closed) return undefined
    if (!evictPooledHandleIfMissing(this.dbPath)) return ''
    return this.withReadOrRecover(allowRecovery, (_db, prepare) => {
      const row = prepare("SELECT COALESCE(MAX(updated_at), '') || ':' || COUNT(*) AS rev FROM model_index").get() as { rev?: string } | undefined
      return typeof row?.rev === 'string' ? row.rev : ''
    })
  }

  /**
   * 读取 `model_index` 版本指纹（用于检测他进程异步更新双语别名后的只读同步，零写盘）。
   * @returns 当前 `model_index` 版本指纹字符串，未建库时返回空串。
   */
  getModelIndexRevision(): string {
    return this.tryGetModelIndexRevision(false) ?? ''
  }

  /** 增量同步内存二分图邻接表，避免单批写入/清除后整表清空重扫 `card_entity_edges`。 */
  private applyGraphCacheDelta(cardEids: ReadonlyMap<string, readonly string[]>): void {
    const cache = this.graphCache
    if (cache === undefined) return
    for (const [cardId, nextEids] of cardEids.entries()) {
      const prevEids = cache.cardToEntities.get(cardId)
      if (prevEids !== undefined) {
        for (const eid of prevEids) {
          const cards = cache.entityToCards.get(eid)
          if (cards === undefined) continue
          const idx = cards.indexOf(cardId)
          if (idx >= 0) {
            if (cards.length === 1) {
              cache.entityToCards.delete(eid)
            } else {
              cards.splice(idx, 1)
            }
          }
        }
      }
      if (nextEids.length === 0) {
        cache.cardToEntities.delete(cardId)
        continue
      }
      const dedupedEids = [...new Set(nextEids)]
      cache.cardToEntities.set(cardId, dedupedEids)
      for (const eid of dedupedEids) {
        let cards = cache.entityToCards.get(eid)
        if (cards === undefined) {
          cards = [cardId]
          cache.entityToCards.set(eid, cards)
        } else if (!cards.includes(cardId)) {
          cards.push(cardId)
        }
      }
    }
  }

  /**
   * 同步单批活跃/变更卡片的预分词、二分图实体边、反链与槽位索引。
   * @param records - 待同步至 SQLite 派生索引表的记忆记录列表。
   * @param commitSeq - 可选一并更新的 `meta.commit_seq` 提交水位线。
   */
  syncRecords(records: readonly MemoryRecord[], commitSeq?: number): void {
    if (records.length === 0) return
    const updatedCardEids = new Map<string, string[]>()
    this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const upsertToken = prepare('INSERT OR REPLACE INTO card_tokens (card_id, revision_hash, tokens_json) VALUES (?, ?, ?)')
        const delToken = prepare('DELETE FROM card_tokens WHERE card_id = ?')
        const delEdges = prepare('DELETE FROM card_entity_edges WHERE card_id = ?')
        const delRefs = prepare('DELETE FROM card_entity_refs WHERE card_id = ?')
        const selectModelIndex = prepare('SELECT aliases_json, tags_json FROM model_index WHERE card_id = ?')
        const upsertEntity = prepare('INSERT OR IGNORE INTO entities (eid, canonical_key, scope_key) VALUES (?, ?, ?)')
        const upsertAlias = prepare('INSERT OR IGNORE INTO entity_aliases (alias_norm, eid, origin) VALUES (?, ?, ?)')
        const upsertEdge = prepare('INSERT OR REPLACE INTO card_entity_edges (card_id, eid, weight) VALUES (?, ?, ?)')
        const upsertRef = prepare('INSERT OR REPLACE INTO card_entity_refs (card_id, scope_key, entity_key) VALUES (?, ?, ?)')
        const upsertSlot = prepare(`
          INSERT INTO temporal_slots (scope_key, slot_key, active_card_id, max_serial, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(scope_key, slot_key) DO UPDATE SET
            active_card_id = excluded.active_card_id,
            max_serial = MAX(temporal_slots.max_serial, excluded.max_serial),
            updated_at = excluded.updated_at
        `)
        const delSlotByCard = prepare('DELETE FROM temporal_slots WHERE active_card_id = ?')
        const upsertMeta = prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')

        for (const row of records) {
          delEdges.run(row.id)
          delRefs.run(row.id)
          if (row.status !== 'active') {
            delToken.run(row.id)
            delSlotByCard.run(row.id)
            updatedCardEids.set(row.id, [])
            continue
          }
          const rev = revisionHashOf(row)
          const modelRow = selectModelIndex.get(row.id) as { aliases_json?: string; tags_json?: string } | undefined
          const extraAliases: string[] = modelRow?.aliases_json ? JSON.parse(modelRow.aliases_json) as string[] : []
          const extraTags: string[] = modelRow?.tags_json ? JSON.parse(modelRow.tags_json) as string[] : []
          const enrichedText = [row.text, row.topic ?? '', ...(row.tags ?? []), ...extraTags, ...extraAliases].filter(Boolean).join(' ')
          const tokens = prepareBM25Tokens(enrichedText)
          upsertToken.run(row.id, rev, JSON.stringify(tokens))

          const scopeKey = scopeKeyOf(row.scope)
          const rowCombined = `${row.text}\n${row.source.detail}`
          const effDomain = row.domain ?? (row.scope.kind === 'workspace' ? 'project' : isStudyMemoryText(rowCombined) ? 'study' : isProjectMemoryText(rowCombined) ? 'project' : 'daily')
          const slotKey = row.slotKey ?? extractDeterministicSlotKey(row.text, effDomain, row.kind)
          if (slotKey !== undefined) {
            upsertSlot.run(scopeKey, slotKey, row.id, row.serialNo ?? 0, row.lastUsedAt)
          }
          const cardEids: string[] = []
          const entityKeys = extractEntityKeys({
            text: row.text,
            ...(row.topic === undefined ? {} : { topic: row.topic }),
            ...(row.globs === undefined ? {} : { globs: row.globs }),
            tags: [...(row.tags ?? []), ...extraTags],
            ...(slotKey === undefined ? {} : { slotKey }),
          })
          for (const ek of entityKeys) {
            const eid = `${scopeKey}|${ek}`
            cardEids.push(eid)
            upsertEntity.run(eid, ek, scopeKey)
            upsertAlias.run(ek.replace(/^[a-z]+:/u, ''), eid, 'deterministic')
            upsertEdge.run(row.id, eid, ek.startsWith('slot:') || ek.startsWith('glob:') ? 1.4 : 1.0)
            upsertRef.run(row.id, scopeKey, ek)
          }
          for (const alias of extraAliases) {
            const clean = alias.trim().toLowerCase()
            if (clean.length < 2) continue
            const eid = `${scopeKey}|alias:${clean}`
            cardEids.push(eid)
            upsertEntity.run(eid, `alias:${clean}`, scopeKey)
            upsertAlias.run(clean, eid, 'llm')
            upsertEdge.run(row.id, eid, 0.9)
          }
          updatedCardEids.set(row.id, cardEids)
        }
        if (commitSeq !== undefined) {
          upsertMeta.run('commit_seq', String(commitSeq))
        }
        db.exec('COMMIT')
        this.applyGraphCacheDelta(updatedCardEids)
      } catch (error) {
        this.graphCache = undefined
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('syncRecords', error)
      }
    }, 'syncRecords')
  }

  /**
   * 显式清除已失效/撤销卡片的全部派生边、分词、信念与槽位（不依赖 ON DELETE CASCADE）。
   * @param ids - 需要从派生索引表中彻底清除的记忆卡 ID 列表。
   */
  purgeCards(ids: readonly MemoryId[]): void {
    if (ids.length === 0) return
    this.withDb('write-existing', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const delToken = prepare('DELETE FROM card_tokens WHERE card_id = ?')
        const delEdge = prepare('DELETE FROM card_entity_edges WHERE card_id = ?')
        const delRef = prepare('DELETE FROM card_entity_refs WHERE card_id = ?')
        const delSlot = prepare('DELETE FROM temporal_slots WHERE active_card_id = ?')
        const delModel = prepare('DELETE FROM model_index WHERE card_id = ?')
        const delStats = prepare('DELETE FROM retrieval_stats WHERE card_id = ?')
        const delVec = prepare('DELETE FROM node_vectors WHERE card_id = ?')
        const delBelief = prepare('DELETE FROM belief_states WHERE card_id = ?')
        for (const id of ids) {
          delToken.run(id)
          delEdge.run(id)
          delRef.run(id)
          delSlot.run(id)
          delModel.run(id)
          delStats.run(id)
          delVec.run(id)
          delBelief.run(id)
        }
        db.exec('COMMIT')
        if (this.graphCache !== undefined) {
          const purged = new Map<string, readonly string[]>()
          for (const id of ids) purged.set(id, [])
          this.applyGraphCacheDelta(purged)
        }
      } catch (error) {
        this.graphCache = undefined
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('purgeCards', error)
      }
    }, 'purgeCards')
  }

  /**
   * 双窗口循环震荡侦测（15 分钟 >=3 次翻转，或近 30 天内近 6 次有效变更出现 V1->V2->V1 循环）。
   * 返回 `true` 时冻结该槽位自动覆写权并转入 `drafts[]`，且绝不将已被冻结拒写的候选写入 `slot_history`。
   * @param scopeKey - 记忆作用域字符串键。
   * @param slotKey - 规范化后的互斥槽位键。
   * @param text - 本次拟写入的槽位正文。
   * @param previousText - 可选被替换前的旧槽位正文。
   * @param nowMs - 参考时间戳（毫秒），默认取当前系统时间。
   * @returns 触发防震荡熔断时返回 `true`。
   */
  recordSlotTransitionAndCheckOscillation(
    scopeKey: string,
    slotKey: string,
    text: string,
    previousText?: string,
    nowMs = Date.now(),
  ): boolean {
    return this.withDb('write-create', (db, prepare) => {
      const hashOf = (raw: string): string =>
        createHash('sha256').update(raw.normalize('NFKC').trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16)
      const valueHash = hashOf(text)
      try {
        db.exec('BEGIN IMMEDIATE')
        const recent = prepare(
          'SELECT value_hash, at_ms FROM slot_history WHERE scope_key = ? AND slot_key = ? ORDER BY id DESC LIMIT 6',
        ).all(scopeKey, slotKey) as { value_hash: string; at_ms: number }[]
        const insertHistory = prepare('INSERT INTO slot_history (scope_key, slot_key, value_hash, at_ms) VALUES (?, ?, ?, ?)')
        let seededPrevious = false
        if (recent.length === 0 && previousText !== undefined && previousText.trim().length > 0) {
          const prevHash = hashOf(previousText)
          insertHistory.run(scopeKey, slotKey, prevHash, nowMs - 1)
          recent.push({ value_hash: prevHash, at_ms: nowMs - 1 })
          seededPrevious = true
        }

        const windowStart = nowMs - 15 * 60_000
        const longWindowStart = nowMs - 30 * 86_400_000
        const recentHashes = [valueHash, ...recent.map(r => r.value_hash)]
        let shortWindowFlips = 0
        for (let i = 0; i < recent.length; i += 1) {
          const entry = recent[i]
          if (entry === undefined || entry.at_ms < windowStart) break
          if (entry.value_hash !== recentHashes[i]) shortWindowFlips += 1
        }
        const longWindowRecent = recent.filter(entry => entry.at_ms >= longWindowStart)
        const isCycle = longWindowRecent.length >= 2
          && longWindowRecent[0]?.value_hash !== valueHash
          && longWindowRecent.slice(1).some(entry => entry.value_hash === valueHash)

        if (shortWindowFlips >= 3 || isCycle) {
          if (seededPrevious) db.exec('COMMIT')
          else db.exec('ROLLBACK')
          return true
        }
        insertHistory.run(scopeKey, slotKey, valueHash, nowMs)
        db.exec('COMMIT')
        return false
      } catch {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        return false
      }
    }) ?? false
  }

  /**
   * 槽位或事实替换 `oldRecord -> newRecord` 时，执行有界 2-hop 因果闭包冲突传播扫描：
   * 1. 1-hop 通过同作用域 `card_entity_refs` 定位直接提及退役实体（`tech:`/`port:`）的活跃卡；
   * 2. 沿记录 `derivedFrom` 血缘及 2-hop 同作用域共享非超级实体（邻接 `<= 48`）追踪依赖的
   *    `pitfall`/`convention`/`experience` 活跃卡；
   * 3. 排除明确提及新实体的卡，去重并限制上限 `<= 32` 防误伤雪崩。
   * @param scopeKey - 目标作用域规范键。
   * @param oldRecord - 被取代的旧事实记录。
   * @param newRecord - 新生效的替代事实记录。
   * @param records - 当前文档记录快照（提供 `status`、`kind`、`derivedFrom` 与双时态边界）。
   * @param options - 可选返回上限、最大实体邻接度与双时态判定时刻。
   * @returns 去重且有界（`<= 32`）的受影响活跃卡片 ID 列表。
   */
  findTwoHopStaleSuspectCardIds(
    scopeKey: string,
    oldRecord: MemoryRecord,
    newRecord: MemoryRecord,
    records: readonly MemoryRecord[],
    options?: {
      readonly maxResults?: number
      readonly maxEntityDegree?: number
      readonly nowMs?: number
    },
  ): MemoryId[] {
    const maxResults = Math.min(
      MAX_STALE_SUSPECT_CLOSURE,
      Math.max(1, Math.trunc(options?.maxResults ?? MAX_STALE_SUSPECT_CLOSURE)),
    )
    const maxEntityDegree = Math.min(
      MAX_STALE_PROPAGATION_ENTITY_DEGREE,
      Math.max(1, Math.trunc(options?.maxEntityDegree ?? MAX_STALE_PROPAGATION_ENTITY_DEGREE)),
    )
    const nowMs = options?.nowMs ?? Date.now()
    const oldKeys = new Set(entityKeysForRecord(oldRecord))
    const newKeys = new Set(entityKeysForRecord(newRecord))
    const retiredKeys = [...oldKeys].filter(k => !newKeys.has(k) && isTechOrPortEntityKey(k))
    if (retiredKeys.length === 0) return []
    const addedKeys = new Set([...newKeys].filter(k => !oldKeys.has(k) && isTechOrPortEntityKey(k)))

    const activeById = new Map<string, MemoryRecord>()
    const derivedChildren = new Map<string, MemoryRecord[]>()
    for (const row of records) {
      if (row.id === oldRecord.id || row.id === newRecord.id) continue
      if (row.status !== 'active') continue
      if (scopeKeyOf(row.scope) !== scopeKey) continue
      if (!isRecordValidAtTime(row, nowMs)) continue
      activeById.set(row.id, row)
      for (const parentId of row.derivedFrom ?? []) {
        const list = derivedChildren.get(parentId)
        if (list === undefined) derivedChildren.set(parentId, [row])
        else list.push(row)
      }
    }

    const entityToCardIds = new Map<string, Set<string>>()
    const cardToEntityKeys = new Map<string, Set<string>>()
    const addEntityRef = (cardId: string, entityKey: string): void => {
      let cards = entityToCardIds.get(entityKey)
      if (cards === undefined) {
        cards = new Set<string>()
        entityToCardIds.set(entityKey, cards)
      }
      cards.add(cardId)
      let keys = cardToEntityKeys.get(cardId)
      if (keys === undefined) {
        keys = new Set<string>()
        cardToEntityKeys.set(cardId, keys)
      }
      keys.add(entityKey)
    }

    this.withDb('readonly', (_db, prepare) => {
      const rows = prepare('SELECT card_id, entity_key FROM card_entity_refs WHERE scope_key = ?').all(scopeKey)
      for (const row of rows) {
        const cardId = readStringColumn(row, 'card_id')
        const entityKey = readStringColumn(row, 'entity_key')
        if (cardId !== undefined && entityKey !== undefined) {
          addEntityRef(cardId, entityKey)
        }
      }
    })

    for (const row of activeById.values()) {
      if (!cardToEntityKeys.has(row.id)) {
        for (const ek of entityKeysForRecord(row)) {
          addEntityRef(row.id, ek)
        }
      }
    }

    const mentionsNewEntityCache = new Map<string, boolean>()
    const mentionsNewEntity = (cardId: string): boolean => {
      if (addedKeys.size === 0) return false
      const cached = mentionsNewEntityCache.get(cardId)
      if (cached !== undefined) return cached
      let matched = false
      const indexedKeys = cardToEntityKeys.get(cardId)
      if (indexedKeys !== undefined) {
        for (const ek of indexedKeys) {
          if (addedKeys.has(ek)) {
            matched = true
            break
          }
        }
      }
      if (!matched) {
        const row = activeById.get(cardId)
        if (row !== undefined) {
          for (const ek of entityKeysForRecord(row)) {
            if (addedKeys.has(ek)) {
              matched = true
              break
            }
          }
        }
      }
      mentionsNewEntityCache.set(cardId, matched)
      return matched
    }

    const suspects: MemoryId[] = []
    const suspectSet = new Set<MemoryId>()
    const hop1Seeds: MemoryId[] = []
    const tryAdd = (row: MemoryRecord | undefined, isHop1: boolean): boolean => {
      if (row === undefined) return false
      if (suspectSet.has(row.id) || suspects.length >= maxResults) return false
      if (!isStaleSuspectTargetKind(row.kind)) return false
      if (mentionsNewEntity(row.id)) return false
      suspectSet.add(row.id)
      suspects.push(row.id)
      if (isHop1) hop1Seeds.push(row.id)
      return true
    }

    // 1-hop: 直接提及退役实体的同作用域活跃卡片
    for (const rk of retiredKeys) {
      const cardIds = entityToCardIds.get(rk)
      if (cardIds === undefined) continue
      for (const cid of cardIds) {
        if (suspects.length >= maxResults) break
        tryAdd(activeById.get(cid), true)
      }
    }

    // 2-hop (血缘): 沿 derivedFrom 因果边从旧记录及 1-hop 标疑卡向下追踪最多 2 跳
    const derivedQueue: { readonly id: string; readonly depth: number }[] = [
      { id: oldRecord.id, depth: 0 },
      ...hop1Seeds.map(id => ({ id, depth: 0 })),
    ]
    const visitedDerived = new Set<string>([oldRecord.id, ...hop1Seeds])
    while (derivedQueue.length > 0 && suspects.length < maxResults) {
      const current = derivedQueue.shift()
      if (current === undefined || current.depth >= 2) continue
      for (const child of derivedChildren.get(current.id) ?? []) {
        if (suspects.length >= maxResults) break
        if (visitedDerived.has(child.id)) continue
        visitedDerived.add(child.id)
        if (mentionsNewEntity(child.id)) continue
        tryAdd(child, false)
        derivedQueue.push({ id: child.id, depth: current.depth + 1 })
      }
    }

    // 2-hop (同作用域共享非超级实体): 邻接度 <= 48 的非超级实体扩展至关联活跃卡片
    const retiredKeySet = new Set(retiredKeys)
    for (const seedId of hop1Seeds) {
      if (suspects.length >= maxResults) break
      const seedEntities = cardToEntityKeys.get(seedId)
      if (seedEntities === undefined) continue
      for (const ek of seedEntities) {
        if (suspects.length >= maxResults) break
        if (retiredKeySet.has(ek) || addedKeys.has(ek) || ek.startsWith('slot:')) continue
        const neighbors = entityToCardIds.get(ek)
        if (neighbors === undefined || neighbors.size === 0 || neighbors.size > maxEntityDegree) continue
        for (const neighborId of neighbors) {
          if (suspects.length >= maxResults) break
          if (neighborId === seedId) continue
          tryAdd(activeById.get(neighborId), false)
        }
      }
    }

    return suspects
  }

  /**
   * 槽位切换 `oldText -> newText` 时，反查同作用域内提及旧实体但未提新实体的其他活跃卡片 ID；
   * 传入 `records` 时自动启用完整 2-hop 因果闭包（`derivedFrom` + 同作用域非超级实体邻接），结果有界 `<= 32`。
   * @param scopeKey - 目标作用域规范键。
   * @param oldRecord - 被取代的旧事实记录。
   * @param newRecord - 新生效的替代事实记录。
   * @param records - 可选文档记录列表；提供时启用 2-hop 因果闭包。
   * @returns 去重且有界（`<= 32`）的受影响卡片 ID 列表。
   */
  findStaleSuspectCardIds(
    scopeKey: string,
    oldRecord: MemoryRecord,
    newRecord: MemoryRecord,
    records?: readonly MemoryRecord[],
  ): MemoryId[] {
    if (records !== undefined) {
      return this.findTwoHopStaleSuspectCardIds(scopeKey, oldRecord, newRecord, records)
    }
    const oldKeys = new Set(entityKeysForRecord(oldRecord))
    const newKeys = new Set(entityKeysForRecord(newRecord))
    const retiredKeys = [...oldKeys].filter(k => !newKeys.has(k) && isTechOrPortEntityKey(k))
    if (retiredKeys.length === 0) return []
    const addedKeys = [...newKeys].filter(k => !oldKeys.has(k) && isTechOrPortEntityKey(k))
    return this.withDb('readonly', (_db, prepare) => {
      const stmt = prepare('SELECT card_id FROM card_entity_refs WHERE scope_key = ? AND entity_key = ?')
      const exempted = new Set<string>()
      for (const nk of addedKeys) {
        for (const row of stmt.all(scopeKey, nk)) {
          const cid = readStringColumn(row, 'card_id')
          if (cid !== undefined) exempted.add(cid)
        }
      }
      const suspects = new Set<MemoryId>()
      for (const rk of retiredKeys) {
        for (const row of stmt.all(scopeKey, rk)) {
          if (suspects.size >= MAX_STALE_SUSPECT_CLOSURE) break
          const cid = readStringColumn(row, 'card_id')
          if (cid !== undefined && cid !== oldRecord.id && cid !== newRecord.id && !exempted.has(cid)) {
            suspects.add(memoryId(cid))
          }
        }
      }
      return [...suspects]
    }) ?? []
  }

  /**
   * 在当前可见候选范围内执行双时态过滤后的有界 2-hop 二分图 PPR 扩展召回（零重复 SQLite 打开）。
   * 传入 `temporalFilter` 时，游走前剪除未生效（`validFrom > nowMs`）或已失效（`validTo <= nowMs`）节点及其边，
   * 防止失效历史事实在 1-hop 或 2-hop 桥接中污染扩展结果。
   * @param seedCardWeights - 初排种子卡片权重映射。
   * @param visibleIds - 当前会话/工作区可见卡片 ID 集合。
   * @param temporalFilter - 可选记录级双时态有效谓词或结构化时态过滤配置。
   * @returns 节点到 PPR 扩展分数的映射。
   */
  expandWithBipartitePPR(
    seedCardWeights: ReadonlyMap<string, number>,
    visibleIds: ReadonlySet<string>,
    temporalFilter?: ((cardId: string) => boolean) | BipartitePprTemporalFilter,
  ): Map<string, number> {
    if (this.closed || seedCardWeights.size === 0 || visibleIds.size === 0) return new Map()
    if (this.graphCache === undefined) {
      const loaded = this.withDb('readonly', (_db, prepare) => {
        const cardToEntities = new Map<string, string[]>()
        const entityToCards = new Map<string, string[]>()
        const rows = prepare('SELECT card_id, eid FROM card_entity_edges').all()
        for (const row of rows) {
          const cardId = readStringColumn(row, 'card_id')
          const eid = readStringColumn(row, 'eid')
          if (cardId === undefined || eid === undefined) continue
          let ents = cardToEntities.get(cardId)
          if (ents === undefined) { ents = []; cardToEntities.set(cardId, ents) }
          ents.push(eid)
          let cards = entityToCards.get(eid)
          if (cards === undefined) { cards = []; entityToCards.set(eid, cards) }
          cards.push(cardId)
        }
        return { cardToEntities, entityToCards }
      })
      if (loaded === undefined) return new Map()
      this.graphCache = loaded
    }
    const nowMs = typeof temporalFilter === 'object' ? (temporalFilter.nowMs ?? Date.now()) : Date.now()
    const validityMemo = new Map<string, boolean>()
    const isValidCard = (cardId: string): boolean => {
      const memoized = validityMemo.get(cardId)
      if (memoized !== undefined) return memoized
      let valid = true
      if (!visibleIds.has(cardId)) {
        valid = false
      } else if (temporalFilter !== undefined) {
        if (typeof temporalFilter === 'function') valid = temporalFilter(cardId)
        else if (temporalFilter.validIds !== undefined && !temporalFilter.validIds.has(cardId)) valid = false
        else if (temporalFilter.isRecordValidAt !== undefined && !temporalFilter.isRecordValidAt(cardId)) valid = false
        else if (temporalFilter.recordsById !== undefined) {
          const rec = temporalFilter.recordsById.get(cardId)
          if (rec !== undefined && !isRecordValidAtTime(rec, nowMs)) valid = false
        }
      }
      validityMemo.set(cardId, valid)
      return valid
    }
    const filteredSeedWeights = new Map<string, number>()
    for (const [cardId, weight] of seedCardWeights.entries()) {
      if (isValidCard(cardId)) {
        filteredSeedWeights.set(cardId, weight)
      }
    }
    if (filteredSeedWeights.size === 0) return new Map()
    return runBipartitePPR(
      filteredSeedWeights,
      this.graphCache.cardToEntities,
      this.graphCache.entityToCards,
      { isCardValid: isValidCard },
    )
  }

  /**
   * 批量保存复合主键 `(card_id, model_fingerprint)` Float32 向量，并在同事务维护模型维度校验。
   * @param entries - 记忆卡 ID、内容修订号与归一化向量的批量条目。
   * @param fingerprint - 当前嵌入模型空间指纹字符串。
   * @returns 全部校验通过并成功提交写入时返回 `true`。
   */
  saveVectors(entries: readonly { id: string; revision: string; vector: readonly number[] }[], fingerprint: string): boolean {
    if (entries.length === 0) return true
    const first = entries[0]
    if (first === undefined || first.vector.length === 0) return false
    const dimensions = first.vector.length
    if (entries.some(entry => entry.vector.length !== dimensions)) return false
    const modelKey = hashString(fingerprint)
    const dimMetaKey = `vector_dim:${modelKey}`
    const now = new Date().toISOString()
    return this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(dimMetaKey, String(dimensions))
        const stmt = prepare(`
          INSERT OR REPLACE INTO node_vectors (card_id, revision_hash, model_fingerprint, dimensions, vector, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        for (const item of entries) {
          stmt.run(item.id, hashString(item.revision), modelKey, dimensions, encodeFloat32(item.vector), now)
        }
        db.exec('COMMIT')
        return true
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('saveVectors', error)
        return false
      }
    }, 'saveVectors') ?? false
  }

  /**
   * 批量加载指定模型指纹下匹配的向量（纯只读零写盘，兼容历史未哈希与新哈希指纹键）。
   * @param candidates - 待检索向量的记忆卡 ID 与修订号列表。
   * @param fingerprint - 目标嵌入模型空间指纹字符串。
   * @returns 命中且修订与维度一致的记忆卡 ID 到向量数组的映射。
   */
  loadVectorsBatch(
    candidates: readonly { id: string; revision: string }[],
    fingerprint: string,
  ): Map<string, number[]> {
    const out = new Map<string, number[]>()
    if (candidates.length === 0) return out
    const modelKey = hashString(fingerprint)
    const dimMetaKey = `vector_dim:${modelKey}`
    this.withDb('readonly', (_db, prepare) => {
      const dimRow = prepare('SELECT value FROM meta WHERE key = ?').get(dimMetaKey) as { value?: string } | undefined
      const expectedMetaDim = dimRow?.value !== undefined ? Number.parseInt(dimRow.value, 10) : undefined
      const revRawById = new Map(candidates.map(c => [c.id, c.revision]))
      const revHashById = new Map(candidates.map(c => [c.id, hashString(c.revision)]))
      const stmt = prepare(
        'SELECT card_id, revision_hash, dimensions, vector FROM node_vectors WHERE model_fingerprint IN (?, ?) AND card_id IN (SELECT value FROM json_each(?))',
      )
      const CHUNK = 200
      for (let i = 0; i < candidates.length; i += CHUNK) {
        const slice = candidates.slice(i, i + CHUNK)
        const rows = stmt.all(modelKey, fingerprint, JSON.stringify(slice.map(c => c.id))) as {
          card_id: string
          revision_hash: string
          dimensions: number
          vector: Uint8Array
        }[]
        for (const row of rows) {
          if (row.revision_hash !== revHashById.get(row.card_id) && row.revision_hash !== revRawById.get(row.card_id)) continue
          if (expectedMetaDim !== undefined && Number.isInteger(expectedMetaDim) && row.dimensions !== expectedMetaDim) continue
          const vec = decodeFloat32(row.vector, row.dimensions)
          if (vec !== undefined) out.set(row.card_id, vec)
        }
      }
    })
    return out
  }

  /**
   * 删除单条记忆在 `node_vectors` 中的派生向量（仅在派生库已存在时写入）。
   * @param cardId - 待清理派生向量的记忆卡 ID。
   */
  deleteVector(cardId: string): void {
    this.withDb('write-existing', (_db, prepare) => {
      prepare('DELETE FROM node_vectors WHERE card_id = ?').run(cardId)
    })
  }

  /**
   * 清空指定嵌入空间指纹下的全部派生向量（维度冲突或模型切换时调用）。
   * @param fingerprint - 需要清空的嵌入模型空间指纹字符串。
   */
  resetVectorModel(fingerprint: string): void {
    const modelKey = hashString(fingerprint)
    const dimMetaKey = `vector_dim:${modelKey}`
    this.withDb('write-existing', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        prepare('DELETE FROM node_vectors WHERE model_fingerprint IN (?, ?)').run(modelKey, fingerprint)
        prepare('DELETE FROM meta WHERE key = ?').run(dimMetaKey)
        db.exec('COMMIT')
      } catch {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
      }
    })
  }

  /**
   * 写入/读取异步模型展开的语义别名、标签与摘要（DeepSeek-Only 零在线阻塞模型优先召回核心）。
   * @param entries - 待持久化的模型索引别名与标签条目列表。
   */
  saveModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    if (entries.length === 0) return
    this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const stmt = prepare(`
          INSERT OR REPLACE INTO model_index (card_id, revision_hash, summary, aliases_json, tags_json, enriched_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        for (const entry of entries) {
          stmt.run(
            entry.id,
            entry.revisionHash,
            entry.summary ?? '',
            JSON.stringify(entry.aliases),
            JSON.stringify(entry.tags),
            entry.enrichedBy,
            entry.updatedAt,
          )
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('saveModelIndexEntries', error)
      }
    }, 'saveModelIndexEntries')
  }

  /**
   * 读取 `model_index` 表中的模型补充摘要、别名与标签映射。
   * @param allowRecovery - 只读打开脏 WAL 失败时是否允许以现有库读写模式触发自动恢复。
   * @returns 记忆卡 ID 到模型索引条目的映射；只读恢复受阻时返回 `undefined`。
   */
  tryLoadModelIndexMap(allowRecovery = false): Map<string, { summary: string; aliases: string[]; tags: string[]; enrichedBy: 'heuristic' | 'llm'; revisionHash: string }> | undefined {
    if (!evictPooledHandleIfMissing(this.dbPath)) return new Map()
    return this.withReadOrRecover(allowRecovery, (_db, prepare) => {
      const out = new Map<string, { summary: string; aliases: string[]; tags: string[]; enrichedBy: 'heuristic' | 'llm'; revisionHash: string }>()
      const rows = prepare('SELECT card_id, revision_hash, summary, aliases_json, tags_json, enriched_by FROM model_index').all() as {
        card_id: string
        revision_hash: string
        summary: string
        aliases_json: string
        tags_json: string
        enriched_by: string
      }[]
      for (const row of rows) {
        out.set(row.card_id, {
          revisionHash: row.revision_hash,
          summary: row.summary,
          aliases: JSON.parse(row.aliases_json) as string[],
          tags: JSON.parse(row.tags_json) as string[],
          enrichedBy: row.enriched_by === 'llm' ? 'llm' : 'heuristic',
        })
      }
      return out
    })
  }

  /**
   * 严格只读加载 `model_index` 映射，只读受阻时回退为空映射。
   * @returns 记忆卡 ID 到模型补充别名/标签条目的映射。
   */
  loadModelIndexMap(): Map<string, { summary: string; aliases: string[]; tags: string[]; enrichedBy: 'heuristic' | 'llm'; revisionHash: string }> {
    return this.tryLoadModelIndexMap(false)
      ?? new Map<string, { summary: string; aliases: string[]; tags: string[]; enrichedBy: 'heuristic' | 'llm'; revisionHash: string }>()
  }

  /**
   * 读取 `retrieval_stats` 派生使用统计（纯只读零写盘）。
   * @param cardIds - 可选记忆卡 ID 过滤列表，省略时返回全表统计。
   * @returns 记忆卡 ID 到检索次数、最近检索时间及效用分的映射。
   */
  loadRetrievalStats(
    cardIds?: readonly MemoryId[],
  ): Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string; readonly utilityScore: number }> {
    const out = new Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string; readonly utilityScore: number }>()
    this.withDb('readonly', (_db, prepare) => {
      if (cardIds === undefined) {
        const rows = prepare('SELECT card_id, retrieval_count, last_retrieved_at, utility_score FROM retrieval_stats').all() as {
          card_id: string
          retrieval_count: number
          last_retrieved_at: string
          utility_score: number
        }[]
        for (const row of rows) {
          out.set(row.card_id as MemoryId, {
            count: typeof row.retrieval_count === 'number' && Number.isFinite(row.retrieval_count) ? Math.max(0, Math.trunc(row.retrieval_count)) : 0,
            lastRetrievedAt: row.last_retrieved_at,
            utilityScore: typeof row.utility_score === 'number' && Number.isFinite(row.utility_score) ? row.utility_score : 0,
          })
        }
        return
      }
      if (cardIds.length === 0) return
      const stmt = prepare(
        'SELECT card_id, retrieval_count, last_retrieved_at, utility_score FROM retrieval_stats WHERE card_id IN (SELECT value FROM json_each(?))',
      )
      const CHUNK = 200
      for (let i = 0; i < cardIds.length; i += CHUNK) {
        const slice = cardIds.slice(i, i + CHUNK)
        const rows = stmt.all(JSON.stringify(slice)) as {
          card_id: string
          retrieval_count: number
          last_retrieved_at: string
          utility_score: number
        }[]
        for (const row of rows) {
          out.set(row.card_id as MemoryId, {
            count: typeof row.retrieval_count === 'number' && Number.isFinite(row.retrieval_count) ? Math.max(0, Math.trunc(row.retrieval_count)) : 0,
            lastRetrievedAt: row.last_retrieved_at,
            utilityScore: typeof row.utility_score === 'number' && Number.isFinite(row.utility_score) ? row.utility_score : 0,
          })
        }
      }
    })
    return out
  }

  /**
   * 原子记录只读检索统计（解耦检索与 `memories.json` 整文件写锁），同时避免并发丢更新与历史计数重复叠加：
   * 插入时以 `baseUseCount + 1` 起步；冲突时按 `MAX(existing, baseUseCount) + 1` 原子自增，返回更新后统计快照。
   * @param items - 命中的记忆卡 ID 或带基线使用次数的条目列表。
   * @param nowIso - 本次检索时间戳（ISO 8601），默认取当前时间。
   * @returns 更新后的记忆卡检索次数与最后检索时间映射。
   */
  recordRetrievalStats(
    items: readonly (MemoryId | { readonly id: MemoryId; readonly baseUseCount: number })[],
    nowIso = new Date().toISOString(),
  ): Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string }> {
    const out = new Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string }>()
    if (items.length === 0) return out
    const normalized = items.map(entry =>
      typeof entry === 'string'
        ? { id: entry, baseUseCount: 0 }
        : { id: entry.id, baseUseCount: Math.max(0, Math.trunc(entry.baseUseCount)) },
    )
    this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const upsert = prepare(`
          INSERT INTO retrieval_stats (card_id, retrieval_count, last_retrieved_at, utility_score)
          VALUES (?, ?, ?, 0)
          ON CONFLICT(card_id) DO UPDATE SET
            retrieval_count = MAX(retrieval_stats.retrieval_count, excluded.retrieval_count - 1) + 1,
            last_retrieved_at = CASE
              WHEN excluded.last_retrieved_at > retrieval_stats.last_retrieved_at THEN excluded.last_retrieved_at
              ELSE retrieval_stats.last_retrieved_at
            END
        `)
        const readBack = prepare('SELECT retrieval_count, last_retrieved_at FROM retrieval_stats WHERE card_id = ?')
        for (const item of normalized) {
          upsert.run(item.id, item.baseUseCount + 1, nowIso)
          const row = readBack.get(item.id) as { retrieval_count: number; last_retrieved_at: string } | undefined
          if (row !== undefined) {
            out.set(item.id, { count: row.retrieval_count, lastRetrievedAt: row.last_retrieved_at })
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('recordRetrievalStats', error)
      }
    }, 'recordRetrievalStats')
    return out
  }

  /**
   * 调整单条或多条记忆在派生统计中的效用分（供 MemoHarness 反馈校准使用；不伪造最后检索时间）。
   * @param cardIds - 需要调整效用分的记忆卡 ID 列表。
   * @param delta - 效用分增量（正值奖励，负值惩罚）。
   * @param floor - 负向惩罚允许触及的效用下限，默认 `-5.0`。
   */
  updateRetrievalUtility(cardIds: readonly MemoryId[], delta: number, floor = -5.0): void {
    if (cardIds.length === 0 || !Number.isFinite(delta) || delta === 0) return
    const boundedFloor = Number.isFinite(floor) ? Math.max(-5.0, Math.min(0, floor)) : -5.0
    const roundedDelta = Math.round(delta * 10_000) / 10_000
    if (roundedDelta === 0) return
    this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        if (roundedDelta < 0 && boundedFloor > -5.0) {
          const initialScore = Math.max(boundedFloor, Math.min(10.0, roundedDelta))
          const stmt = prepare(`
            INSERT INTO retrieval_stats (card_id, retrieval_count, last_retrieved_at, utility_score)
            VALUES (?, 0, '', ?)
            ON CONFLICT(card_id) DO UPDATE SET
              utility_score = CASE
                WHEN retrieval_stats.utility_score <= ? THEN retrieval_stats.utility_score
                ELSE MAX(?, MIN(10.0, ROUND(retrieval_stats.utility_score + ?, 4)))
              END
          `)
          for (const id of cardIds) stmt.run(id, initialScore, boundedFloor, boundedFloor, roundedDelta)
        } else {
          const initialScore = Math.max(-5.0, Math.min(10.0, roundedDelta))
          const stmt = prepare(`
            INSERT INTO retrieval_stats (card_id, retrieval_count, last_retrieved_at, utility_score)
            VALUES (?, 0, '', ?)
            ON CONFLICT(card_id) DO UPDATE SET
              utility_score = MAX(-5.0, MIN(10.0, ROUND(retrieval_stats.utility_score + ?, 4)))
          `)
          for (const id of cardIds) stmt.run(id, initialScore, roundedDelta)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('updateRetrievalUtility', error)
      }
    }, 'updateRetrievalUtility')
  }

  /**
   * 读取 `belief_states` 表持久化的演化信念状态（纯只读零写盘；库或表缺失时返回空 `Map` 且不创建文件）。
   * @param cardIds - 可选记忆卡 ID 列表，省略时加载全部已持久化信念状态。
   * @returns 记忆卡 ID 到规范化信念状态对象的映射。
   */
  loadBeliefStates(cardIds?: readonly MemoryId[]): Map<MemoryId, MemoryBeliefState> {
    const out = new Map<MemoryId, MemoryBeliefState>()
    if (!evictPooledHandleIfMissing(this.dbPath)) return out
    if (cardIds !== undefined && cardIds.length === 0) return out
    this.withDb('readonly', (_db, prepare) => {
      const hasTable = prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'belief_states'").get()
      if (hasTable === undefined) return
      const parseAndAdd = (rows: readonly { card_id: string; belief_json: string }[]): void => {
        for (const row of rows) {
          try {
            const parsed: unknown = JSON.parse(row.belief_json)
            out.set(row.card_id as MemoryId, parseBeliefState(parsed))
          } catch {
            /* Ignore corrupted derived belief row; callers fall back to durable record beliefState. */
          }
        }
      }
      if (cardIds === undefined) {
        const rows = prepare('SELECT card_id, belief_json FROM belief_states').all() as {
          card_id: string
          belief_json: string
        }[]
        parseAndAdd(rows)
        return
      }
      const stmt = prepare(
        'SELECT card_id, belief_json FROM belief_states WHERE card_id IN (SELECT value FROM json_each(?))',
      )
      const CHUNK = 200
      for (let i = 0; i < cardIds.length; i += CHUNK) {
        const slice = cardIds.slice(i, i + CHUNK)
        const rows = stmt.all(JSON.stringify(slice)) as {
          card_id: string
          belief_json: string
        }[]
        parseAndAdd(rows)
      }
    }, 'loadBeliefStates')
    return out
  }

  /**
   * 写入或更新单条记忆的演化信念状态，返回是否成功持久落盘。
   * @param cardId - 目标记忆卡 ID。
   * @param belief - 待持久化的演化信念状态。
   * @param updatedAt - 可选更新时间戳（ISO 8601）。
   * @returns 写入提交成功时返回 `true`。
   */
  upsertBeliefState(cardId: MemoryId, belief: MemoryBeliefState, updatedAt?: string): boolean {
    return this.upsertBeliefStatesBatch([{
      cardId,
      belief,
      ...(updatedAt === undefined ? {} : { updatedAt }),
    }])
  }

  /**
   * 批量写入或更新多条记忆的演化信念状态，返回是否成功持久落盘。
   * @param entries - 包含记忆卡 ID、信念状态及可选更新时间的批量条目。
   * @returns 事务提交成功或列表为空时返回 `true`。
   */
  upsertBeliefStatesBatch(
    entries: readonly { readonly cardId: MemoryId; readonly belief: MemoryBeliefState; readonly updatedAt?: string }[],
  ): boolean {
    if (entries.length === 0) return true
    const normalized: { readonly cardId: MemoryId; readonly json: string; readonly updatedAt: string }[] = []
    const fallbackNow = new Date().toISOString()
    for (const entry of entries) {
      try {
        const valid = parseBeliefState(entry.belief)
        normalized.push({
          cardId: entry.cardId,
          json: JSON.stringify(valid),
          updatedAt: entry.updatedAt ?? valid.updatedAt ?? fallbackNow,
        })
      } catch (error) {
        this.recordPersistenceError('upsertBeliefStatesBatch', error)
        return false
      }
    }
    return this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const stmt = prepare(`
          INSERT OR REPLACE INTO belief_states (card_id, belief_json, updated_at)
          VALUES (?, ?, ?)
        `)
        for (const item of normalized) {
          stmt.run(item.cardId, item.json, item.updatedAt)
        }
        db.exec('COMMIT')
        return true
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        this.recordPersistenceError('upsertBeliefStatesBatch', error)
        return false
      }
    }, 'upsertBeliefStatesBatch') === true
  }

  /**
   * 读取 `meta` 表任意键（纯只读零写盘）。
   * @param key - 元数据表键名。
   * @returns 对应的字符串值；键或数据库不存在时返回 `undefined`。
   */
  getMetaValue(key: string): string | undefined {
    return this.withDb('readonly', (_db, prepare) => {
      const row = prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
      return typeof row?.value === 'string' ? row.value : undefined
    })
  }

  /**
   * 写入 `meta` 表任意键（仅在允许落盘的非只读路径调用）。
   * @param key - 元数据表键名。
   * @param value - 待持久化的字符串值。
   * @returns 写入成功时返回 `true`。
   */
  setMetaValue(key: string, value: string): boolean {
    return this.withDb('write-create', (_db, prepare) => {
      prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
      return true
    }, 'setMetaValue') ?? false
  }

  /**
   * 申请跨进程工作区/全局级后台巩固单飞租约（带单调递增 `fencing_token` 防慢 LLM 僵尸写）。
   * @param scopeKey - 目标作用域唯一键。
   * @param ownerId - 当前持锁实例标识。
   * @param ttlMs - 租约有效时长（毫秒），默认 60000。
   * @param nowMs - 参考时间戳（毫秒），默认取当前时间。
   * @returns 获取成功时返回带 `fencingToken` 的租约凭证；被其他活跃持锁方占用时返回 `undefined`。
   */
  acquireConsolidationLease(scopeKey: string, ownerId: string, ttlMs = 60_000, nowMs = Date.now()): ConsolidationLeaseReceipt | undefined {
    return this.withDb('write-create', (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const existing = prepare('SELECT fencing_token, owner_id, expires_at_ms FROM consolidation_leases WHERE scope_key = ?').get(scopeKey) as {
          fencing_token: number
          owner_id: string
          expires_at_ms: number
        } | undefined
        if (existing !== undefined && existing.expires_at_ms > nowMs && existing.owner_id !== ownerId) {
          db.exec('ROLLBACK')
          return undefined
        }
        const nextToken = (existing?.fencing_token ?? 0) + 1
        const expiresAtMs = nowMs + ttlMs
        prepare(`
          INSERT OR REPLACE INTO consolidation_leases (scope_key, fencing_token, owner_pid, owner_id, expires_at_ms)
          VALUES (?, ?, ?, ?, ?)
        `).run(scopeKey, nextToken, process.pid, ownerId, expiresAtMs)
        db.exec('COMMIT')
        return { scopeKey, fencingToken: nextToken, ownerId, expiresAtMs }
      } catch {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        return undefined
      }
    })
  }

  /**
   * 校验当前租约 `fencing_token` 仍有效且未被他进程抢占（提交写锁内必查，允许脏 WAL 自动恢复）。
   * @param receipt - 待核验的巩固租约凭证。
   * @param nowMs - 参考时间戳（毫秒），默认取当前时间。
   * @returns 租约未过期且令牌与持有者均匹配时返回 `true`。
   */
  isConsolidationLeaseValid(receipt: ConsolidationLeaseReceipt, nowMs = Date.now()): boolean {
    return this.withReadOrRecover(true, (_db, prepare) => {
      const row = prepare('SELECT fencing_token, owner_id, expires_at_ms FROM consolidation_leases WHERE scope_key = ?').get(receipt.scopeKey) as {
        fencing_token: number
        owner_id: string
        expires_at_ms: number
      } | undefined
      return row !== undefined
        && row.fencing_token === receipt.fencingToken
        && row.owner_id === receipt.ownerId
        && row.expires_at_ms > nowMs
    }) ?? false
  }

  /**
   * 释放已完成的巩固租约（仅释放匹配 fencing_token 的本方租约；若库已关闭则安全跳过）。
   * @param receipt - 待释放的巩固租约凭证。
   */
  releaseConsolidationLease(receipt: ConsolidationLeaseReceipt): void {
    if (this.closed) return
    this.withDb('write-existing', (_db, prepare) => {
      prepare('DELETE FROM consolidation_leases WHERE scope_key = ? AND fencing_token = ? AND owner_id = ?')
        .run(receipt.scopeKey, receipt.fencingToken, receipt.ownerId)
    })
  }

  /**
   * 子代理追加记忆提案至隔离提案箱 Outbox（严禁直写真源）；返回是否真正持久落盘。
   * @param record - 除状态外完整的子代理提案记录内容。
   * @returns 成功写入 Outbox 表时返回 `true`。
   */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean {
    return this.withDb('write-create', (_db, prepare) => {
      prepare(`
        INSERT OR REPLACE INTO subagent_proposals
        (proposal_id, root_session_id, subagent_session_id, workspace_id, base_commit_seq, trust_tier, tainted, status, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        record.proposalId,
        record.rootSessionId,
        record.subagentSessionId,
        record.workspaceId ?? null,
        record.baseCommitSeq,
        record.trustTier,
        record.tainted ? 1 : 0,
        record.payloadJson,
        record.createdAt,
      )
      return true
    }) === true
  }

  /**
   * 列出主会话待结算的子代理提案（写路径前置读，允许脏 WAL 自动恢复）。
   * @param rootSessionId - 主根会话 ID。
   * @returns 按创建时间升序排列的 `pending` 状态子代理提案列表。
   */
  listPendingSubagentProposals(rootSessionId: string): SubagentProposalRecord[] {
    return this.withReadOrRecover(true, (_db, prepare) => {
      const rows = prepare(
        "SELECT proposal_id, root_session_id, subagent_session_id, workspace_id, base_commit_seq, trust_tier, tainted, status, payload_json, created_at FROM subagent_proposals WHERE root_session_id = ? AND status = 'pending' ORDER BY created_at ASC",
      ).all(rootSessionId) as {
        proposal_id: string
        root_session_id: string
        subagent_session_id: string
        workspace_id: string | null
        base_commit_seq: number
        trust_tier: string
        tainted: number
        status: string
        payload_json: string
        created_at: string
      }[]
      return rows.map(row => ({
        proposalId: row.proposal_id,
        rootSessionId: row.root_session_id,
        subagentSessionId: row.subagent_session_id,
        ...(row.workspace_id === null ? {} : { workspaceId: row.workspace_id }),
        baseCommitSeq: row.base_commit_seq,
        trustTier: row.trust_tier as MemoryTrustTier,
        tainted: row.tainted === 1,
        status: row.status as SubagentProposalRecord['status'],
        payloadJson: row.payload_json,
        createdAt: row.created_at,
      }))
    }) ?? []
  }

  /**
   * 标记子代理提案已结算/弃权/拒绝。
   * @param proposalId - 子代理提案唯一 ID。
   * @param status - 结算后的目标状态。
   */
  markSubagentProposalStatus(proposalId: string, status: SubagentProposalRecord['status']): void {
    this.withDb('write-existing', (_db, prepare) => {
      prepare('UPDATE subagent_proposals SET status = ? WHERE proposal_id = ?').run(status, proposalId)
    })
  }

  /**
   * 返回当前实例对应的派生 SQLite 绝对文件路径。
   * @returns SQLite 运行时派生库文件绝对路径。
   */
  getDbPath(): string {
    return this.dbPath
  }

  /** 同步关闭当前路径在进程连接池中的 SQLite 句柄并清空内存二分图缓存，确保 Windows 零残留文件锁。 */
  close(): void {
    this.closed = true
    this.graphCache = undefined
    closeRuntimeDb(this.dbPath)
  }
}

/**
 * 基于 `MemoryRuntimeDb` 构建兼容只读回退旧向量库的 `VectorCacheLike` 适配器。
 * @param runtimeDb - 承载当前向量持久化的 SQLite 运行时派生库。
 * @param legacyVectorPath - 可选旧版独立向量库路径，用于迁移过渡期只读回退。
 * @returns 遵循只读/写入与释放契约的向量缓存适配器实例。
 */
export function createRuntimeVectorCache(runtimeDb: MemoryRuntimeDb, legacyVectorPath?: string): VectorCacheLike {
  let closed = false
  const isDisposed = () => closed || runtimeDb.isClosed()
  const withLegacyReader = <T>(fn: (reader: VectorCache) => T): T | undefined => {
    if (isDisposed() || legacyVectorPath === undefined || !existsSync(legacyVectorPath)) return undefined
    // Open and immediately close a strictly read-only handle per legacy fallback load so Plan-mode
    // never mutates legacy SQLite files or creates -wal/-shm, and never conflicts with writers / Windows cleanup.
    const reader = new VectorCache(legacyVectorPath, { readOnly: true })
    try {
      return fn(reader)
    } finally {
      reader.close()
    }
  }
  const withLegacyWriter = (fn: (writer: VectorCache) => void): void => {
    if (isDisposed() || legacyVectorPath === undefined || !existsSync(legacyVectorPath)) return
    const writer = new VectorCache(legacyVectorPath)
    try {
      fn(writer)
    } finally {
      writer.close()
    }
  }
  return {
    load(keys, fingerprint) {
      if (isDisposed() || keys.length === 0) return new Map()
      const loaded = runtimeDb.loadVectorsBatch(keys, fingerprint)
      if (loaded.size < keys.length) {
        const missed = keys.filter(item => !loaded.has(item.id))
        const legacyHits = withLegacyReader(reader => reader.load(missed, fingerprint))
        if (legacyHits !== undefined) {
          for (const [id, vec] of legacyHits.entries()) {
            loaded.set(id, vec)
          }
        }
      }
      return loaded
    },
    saveEmbeddings(entries, fingerprint) {
      if (isDisposed()) return false
      return runtimeDb.saveVectors(entries, fingerprint)
    },
    saveEmbedding(id, revision, fingerprint, vector) {
      if (isDisposed()) return false
      return runtimeDb.saveVectors([{ id, revision, vector }], fingerprint)
    },
    deleteEmbedding(id) {
      if (isDisposed()) return
      runtimeDb.deleteVector(id)
      withLegacyWriter((writer) => { writer.deleteEmbedding(id) })
    },
    resetModel(fingerprint) {
      if (isDisposed()) return
      runtimeDb.resetVectorModel(fingerprint)
      withLegacyWriter((writer) => { writer.resetModel(fingerprint) })
    },
    close() {
      closed = true
    },
  }
}
