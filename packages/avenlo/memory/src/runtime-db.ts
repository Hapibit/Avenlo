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
import { closeAllEpisodicTimelineDbs, closeEpisodicTimelineDb } from './episodic-db.ts'
import { isProjectMemoryText, isStudyMemoryText } from './confirmation-policy.ts'
import { memoryId, parseBeliefState } from './durable.ts'
import { extractDeterministicSlotKey, extractEntityKeys } from './fsrs.ts'
import { computeRecordRevisionHash, errorMessage, parseJsonStringArray, pickDefined, touchLruMap } from './internal-helpers.ts'
import { reportMemoryUnexpectedFallback, scopeKeyOf } from './ops-log.ts'
import type { MemoryBeliefState, MemoryId, MemoryIndexEntry, MemoryRecord, MemoryTrustTier } from './types.ts'
import { isRecordValidAtTime } from './validity.ts'
import { VectorCache, type VectorCacheLike } from './vector-cache.ts'
export { isRecordValidAtTime } from './validity.ts'

/** 单次 2-hop 冲突传播标疑卡片最大返回上限，防止误伤雪崩。 */
export const MAX_STALE_SUSPECT_CLOSURE = 32
/** 2-hop 冲突传播与二分图扩展允许穿过的单实体最大邻接度（过滤超高频超级实体节点）。 */
const MAX_STALE_PROPAGATION_ENTITY_DEGREE = 48

/** `MemoryRuntimeDb` 写入状态：区分已提交/无操作、实例已关闭与持久化异常。 */
export type RuntimeDbWriteStatus = 'ok' | 'closed' | 'error'
/** `expandWithBipartitePPR` 可选双时态过滤选项：在游走前剪除未生效或已失效节点及其边。 */
export interface BipartitePprTemporalFilter {
  readonly isRecordValidAt?: (cardId: string) => boolean
  readonly validIds?: ReadonlySet<string>
  readonly recordsById?: ReadonlyMap<string, Pick<MemoryRecord, 'validFrom' | 'validTo'>>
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

function pushMapArray<T>(map: Map<string, T[]>, key: string, value: T, dedupe = false): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else if (!dedupe || !list.includes(value)) list.push(value)
}

function addMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key)
  if (set === undefined) { set = new Set<string>(); map.set(key, set) }
  set.add(value)
}

function entityKeysForRecord(row: Pick<MemoryRecord, 'text' | 'topic' | 'tags' | 'globs'>): string[] {
  return extractEntityKeys({ text: row.text, ...pickDefined({ topic: row.topic, tags: row.tags, globs: row.globs }) })
}

type ModelIndexView = { summary: string; aliases: string[]; tags: string[]; enrichedBy: 'heuristic' | 'llm'; revisionHash: string }

type LeaseRow = { fencing_token: number; owner_id: string; expires_at_ms: number }

type ModelIndexDbRow = {
  card_id: string
  revision_hash: string
  summary: string
  aliases_json: string
  tags_json: string
  enriched_by: string
}

type SubagentProposalRow = {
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
}

function isStaleSuspectTargetKind(kind: MemoryRecord['kind']): boolean {
  return kind === 'pitfall' || kind === 'convention' || kind === 'experience'
}

function diffTechOrPortKeys(
  oldRecord: MemoryRecord,
  newRecord: MemoryRecord,
): { readonly retiredKeys: string[]; readonly addedKeys: Set<string> } {
  const oldKeys = new Set(entityKeysForRecord(oldRecord))
  const newKeys = new Set(entityKeysForRecord(newRecord))
  return {
    retiredKeys: [...oldKeys].filter(k => !newKeys.has(k) && isTechOrPortEntityKey(k)),
    addedKeys: new Set([...newKeys].filter(k => !oldKeys.has(k) && isTechOrPortEntityKey(k))),
  }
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

/** 内存有界 2-hop 二分图 Personalized PageRank（HippoRAG 2 无损原文节点 + 轻量实体节点）。 */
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

function closeSqliteDbSafely(
  db: DatabaseSync,
  context: string,
  onError?: (error: unknown) => void,
): void {
  try {
    db.close()
  } catch (closeError) {
    if (closeError instanceof Error && /not open|closed/iu.test(closeError.message)) return
    if (onError !== undefined) onError(closeError)
    else reportMemoryUnexpectedFallback(`runtime-db ${context}`, closeError)
  }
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
  } catch (error) {
    reportMemoryUnexpectedFallback('runtime-db readFileIdentity', error, 'fs')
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
  closeSqliteDbSafely(handle.db, `disposePooledHandle:${reason}`)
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
    touchLruMap(handle.statements, sql, existing, MAX_CACHED_STATEMENTS_PER_HANDLE)
    runtimeDbPoolCounters.statementCacheHits += 1
    return existing
  }
  const compiled = handle.db.prepare(sql)
  runtimeDbPoolCounters.statementCacheMisses += 1
  touchLruMap(handle.statements, sql, compiled, MAX_CACHED_STATEMENTS_PER_HANDLE)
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
      } catch (walError) {
        // 网络盘等不支持 WAL 的环境自动回退回滚日志。
        if (!(walError instanceof Error && /wal|lock|busy|readonly|disk|not supported/iu.test(walError.message))) {
          onError?.(walError)
        }
      }
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec(RUNTIME_SCHEMA_SQL)
    }
    const identity = readFileIdentity(filePath)
    if (identity === undefined) {
      onError?.(new Error(`memory-runtime-db: unable to stat opened SQLite database at ${filePath}`))
      closeSqliteDbSafely(db, 'openFreshPooledHandle-stat-failed', onError)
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
      closeSqliteDbSafely(db, 'openFreshPooledHandle-catch', onError)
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

/** 同步关闭当前路径在进程连接池中的 SQLite 句柄并清空预编译语句缓存。 */
export function closeRuntimeDb(dbPathOrDirectory: string): boolean {
  closeEpisodicTimelineDb(dbPathOrDirectory)
  for (const candidate of [dbPathOrDirectory, join(dbPathOrDirectory, 'memory-index.sqlite')]) {
    const handle = runtimeDbHandlePool.get(canonicalDbPoolKey(candidate))
    if (handle !== undefined) {
      disposePooledHandle(handle, 'explicit')
      return true
    }
  }
  return false
}

/** 同步关闭当前进程句柄池内全部打开的 SQLite 运行时句柄并清空预编译语句缓存。 */
export function closeAllRuntimeDbs(): number {
  closeAllEpisodicTimelineDbs()
  const entries = [...runtimeDbHandlePool.values()]
  for (const handle of entries) disposePooledHandle(handle, 'explicit')
  return entries.length
}

/** 读取进程级 `MemoryRuntimeDb` 持久句柄池与预编译语句缓存的只读运行指标快照。 */
export function getRuntimeDbPoolStats(): RuntimeDbPoolStats {
  let cachedStatements = 0
  for (const handle of runtimeDbHandlePool.values()) cachedStatements += handle.statements.size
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
      message: errorMessage(error),
      at: new Date().toISOString(),
    }
  }

  private rollbackTransactionSafely(db: DatabaseSync, operation: string): void {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      if (!(rollbackError instanceof Error && /no transaction/iu.test(rollbackError.message))) {
        this.recordPersistenceError(`${operation}.rollback`, rollbackError)
      }
    }
  }

  private withTx<T>(
    mode: 'write-existing' | 'write-create',
    operation: string,
    fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => { readonly result: T; readonly rollback?: boolean },
    onError?: () => void,
  ): T | undefined {
    return this.withDb(mode, (db, prepare) => {
      try {
        db.exec('BEGIN IMMEDIATE')
        const { result, rollback } = fn(db, prepare)
        if (rollback) db.exec('ROLLBACK')
        else db.exec('COMMIT')
        return result
      } catch (error) {
        onError?.()
        this.rollbackTransactionSafely(db, operation)
        this.recordPersistenceError(operation, error)
        return undefined
      }
    }, operation)
  }

  private queryChunkedByIds(
    ids: readonly string[],
    prepare: (sql: string) => StatementSync,
    sql: string,
    onRows: (rows: unknown[]) => void,
    extraParams: readonly (string | number)[] = [],
  ): void {
    const stmt = prepare(sql)
    for (let i = 0; i < ids.length; i += 200) {
      onRows(stmt.all(...extraParams, JSON.stringify(ids.slice(i, i + 200))))
    }
  }

  /** 返回最近一次 SQLite 持久化写失败诊断信息（无失败时返回 `undefined`）。 */
  getLastPersistenceError(): RuntimeDbPersistenceError | undefined { return this.lastPersistenceError }

  /** 返回本实例累计观察到的 SQLite 持久化写失败次数。 */
  getPersistenceFailureCount(): number { return this.persistenceFailureCount }

  /** 清除最近一次持久化错误快照（累计失败次数单调保留供诊断）。 */
  clearLastPersistenceError(): void { this.lastPersistenceError = undefined }

  /** 返回当前 `MemoryRuntimeDb` 实例是否已被不可逆关闭。 */
  isClosed(): boolean { return this.closed }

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

  /** 执行 WAL 检查点并同步刷新池化句柄文件身份，避免本进程写入后被后续池查询误淘汰。 */
  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): boolean {
    if (this.closed) return false
    return this.withDb('write-existing', (db) => { db.exec(`PRAGMA wal_checkpoint(${mode})`); return true }, 'checkpointWal') ?? false
  }

  private withReadOrRecover<T>(
    allowRecovery: boolean, fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
  ): T | undefined {
    if (this.closed) return undefined
    const first = this.withDb('readonly', fn)
    if (this.isClosed() || first !== undefined || !allowRecovery || !existsSync(this.dbPath)) return first
    // 非只读写路径遇到异常退出的脏 WAL（缺 -shm / SQLITE_READONLY_RECOVERY）时，允许以既有库读写打开触发 SQLite WAL 自动恢复。
    return this.withDb('write-existing', fn)
  }

  /** 检查底层 SQLite 派生库是否缺失、空表或水位线落后于主账本（用于删库/写失败后自动重建）。 */
  needsRebuild(expectedCommitSeq?: number): boolean {
    if (this.closed) return false
    if (!evictPooledHandleIfMissing(this.dbPath)) return true
    const count = this.withDb('readonly', (_db, prepare) => {
      const row = prepare('SELECT COUNT(*) AS cnt FROM card_tokens').get() as { cnt?: number } | undefined
      return typeof row?.cnt === 'number' ? row.cnt : 0
    })
    if (count === undefined || count === 0) return true
    return expectedCommitSeq !== undefined && expectedCommitSeq > 0 && this.getMetaCommitSeq() < expectedCommitSeq
  }

  /** 主动失效内存二分图邻接缓存（供跨进程水位线同步后强制重读）。 */
  invalidateGraphCache(): void { this.graphCache = undefined }

  private withReadMissingFallback<T>(
    allowRecovery: boolean,
    missingFallback: T,
    reader: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T,
  ): T | undefined {
    if (this.closed) return undefined
    if (!evictPooledHandleIfMissing(this.dbPath)) return missingFallback
    return this.withReadOrRecover(allowRecovery, reader)
  }

  /** 区分“库未建/无值（返回 0）”与“只读打开脏 WAL 失败（返回 undefined）”的跨进程水位线读取。 */
  tryGetMetaCommitSeq(allowRecovery = false): number | undefined {
    return this.withReadMissingFallback(allowRecovery, 0, (_db, prepare) => {
      const row = prepare("SELECT value FROM meta WHERE key = 'commit_seq'").get() as { value?: string } | undefined
      const parsed = row?.value !== undefined ? Number.parseInt(row.value, 10) : 0
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
    })
  }

  /** 读取跨进程持久化的单调水位线 `meta.commit_seq`（严格只读，零磁盘写入）。 */
  getMetaCommitSeq(): number { return this.tryGetMetaCommitSeq(false) ?? 0 }

  /** 区分“库未建/空表（返回空串）”与“只读打开脏 WAL 失败（返回 undefined）”的模型别名版本指纹读取。 */
  tryGetModelIndexRevision(allowRecovery = false): string | undefined {
    return this.withReadMissingFallback(allowRecovery, '', (_db, prepare) => {
      const row = prepare("SELECT COALESCE(MAX(updated_at), '') || ':' || COUNT(*) AS rev FROM model_index").get() as {
        rev?: string
      } | undefined
      return typeof row?.rev === 'string' ? row.rev : ''
    })
  }

  /** 读取 `model_index` 版本指纹（用于检测他进程异步更新双语别名后的只读同步，零写盘）。 */
  getModelIndexRevision(): string { return this.tryGetModelIndexRevision(false) ?? '' }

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
          if (idx >= 0) { if (cards.length === 1) cache.entityToCards.delete(eid); else cards.splice(idx, 1) }
        }
      }
      if (nextEids.length === 0) {
        cache.cardToEntities.delete(cardId)
        continue
      }
      const dedupedEids = [...new Set(nextEids)]
      cache.cardToEntities.set(cardId, dedupedEids)
      for (const eid of dedupedEids) pushMapArray(cache.entityToCards, eid, cardId, true)
    }
  }

  /** 同步单批活跃/变更卡片的预分词、二分图实体边、反链与槽位索引；成功返回 `true`。 */
  syncRecords(records: readonly MemoryRecord[], commitSeq?: number): boolean {
    if (records.length === 0) return true
    const updatedCardEids = new Map<string, string[]>()
    return this.withTx('write-create', 'syncRecords', (_db, prepare) => {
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
        const rev = computeRecordRevisionHash(row)
        const modelRow = selectModelIndex.get(row.id) as { aliases_json?: string; tags_json?: string } | undefined
        const extraAliases = parseJsonStringArray(modelRow?.aliases_json, (err) => { reportMemoryUnexpectedFallback(`model_index corrupt aliases_json (${row.id})`, err) })
        const extraTags = parseJsonStringArray(modelRow?.tags_json, (err) => { reportMemoryUnexpectedFallback(`model_index corrupt tags_json (${row.id})`, err) })
        const enrichedText = [row.text, row.topic ?? '', ...(row.tags ?? []), ...extraTags, ...extraAliases].filter(Boolean).join(' ')
        upsertToken.run(row.id, rev, JSON.stringify(prepareBM25Tokens(enrichedText)))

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
          tags: [...(row.tags ?? []), ...extraTags],
          ...pickDefined({ topic: row.topic, globs: row.globs, slotKey }),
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
      if (commitSeq !== undefined) upsertMeta.run('commit_seq', String(commitSeq))
      this.applyGraphCacheDelta(updatedCardEids)
      return { result: true }
    }, () => { this.graphCache = undefined }) === true
  }

  /** 显式清除已失效/撤销卡片的全部派生边、分词、信念与槽位，并同步推进 `meta.commit_seq`。 */
  purgeCards(ids: readonly MemoryId[], commitSeq?: number): void {
    if (ids.length === 0 && commitSeq === undefined) return
    this.withTx('write-existing', 'purgeCards', (_db, prepare) => {
      if (ids.length > 0) {
        const tables = ['card_tokens', 'card_entity_edges', 'card_entity_refs', 'model_index', 'retrieval_stats', 'node_vectors', 'belief_states']
        const delStmts = [...tables.map(t => prepare(`DELETE FROM ${t} WHERE card_id = ?`)), prepare('DELETE FROM temporal_slots WHERE active_card_id = ?')]
        for (const id of ids) for (const stmt of delStmts) stmt.run(id)
        if (this.graphCache !== undefined) this.applyGraphCacheDelta(new Map<string, readonly string[]>(ids.map(id => [id, []])))
      }
      if (commitSeq !== undefined) prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('commit_seq', String(commitSeq))
      return { result: undefined }
    }, () => { this.graphCache = undefined })
  }

  /** 双窗口循环震荡侦测；触发防震荡熔断返回 `true` 并转草稿而不写入 `slot_history`。 */
  recordSlotTransitionAndCheckOscillation(
    scopeKey: string,
    slotKey: string,
    text: string,
    previousText?: string,
    nowMs = Date.now(),
  ): boolean {
    const hashOf = (raw: string): string =>
      createHash('sha256').update(raw.normalize('NFKC').trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16)
    const valueHash = hashOf(text)
    return this.withTx('write-create', 'detectSlotOscillation', (_db, prepare) => {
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
        return { result: true, rollback: !seededPrevious }
      }
      insertHistory.run(scopeKey, slotKey, valueHash, nowMs)
      return { result: false }
    }) ?? false
  }

  /** 槽位或事实替换 `oldRecord -> newRecord` 时执行有界 2-hop 因果闭包冲突传播扫描（`<= 32`）。 */
  findTwoHopStaleSuspectCardIds(
    scopeKey: string, oldRecord: MemoryRecord, newRecord: MemoryRecord, records: readonly MemoryRecord[],
    options?: { readonly maxResults?: number; readonly maxEntityDegree?: number; readonly nowMs?: number },
  ): MemoryId[] {
    const maxResults = Math.min(MAX_STALE_SUSPECT_CLOSURE, Math.max(1, Math.trunc(options?.maxResults ?? MAX_STALE_SUSPECT_CLOSURE)))
    const maxEntityDegree = Math.min(
      MAX_STALE_PROPAGATION_ENTITY_DEGREE,
      Math.max(1, Math.trunc(options?.maxEntityDegree ?? MAX_STALE_PROPAGATION_ENTITY_DEGREE)),
    )
    const nowMs = options?.nowMs ?? Date.now()
    const { retiredKeys, addedKeys } = diffTechOrPortKeys(oldRecord, newRecord)
    if (retiredKeys.length === 0) return []

    const activeById = new Map<string, MemoryRecord>()
    const derivedChildren = new Map<string, MemoryRecord[]>()
    for (const row of records) {
      if (row.id === oldRecord.id || row.id === newRecord.id || row.status !== 'active') continue
      if (scopeKeyOf(row.scope) !== scopeKey || !isRecordValidAtTime(row, nowMs)) continue
      activeById.set(row.id, row)
      for (const parentId of row.derivedFrom ?? []) pushMapArray(derivedChildren, parentId, row)
    }
    const entityToCardIds = new Map<string, Set<string>>()
    const cardToEntityKeys = new Map<string, Set<string>>()
    const addEntityRef = (cardId: string, entityKey: string): void => {
      addMapSet(entityToCardIds, entityKey, cardId)
      addMapSet(cardToEntityKeys, cardId, entityKey)
    }
    this.withDb('readonly', (_db, prepare) => {
      for (const row of prepare('SELECT card_id, entity_key FROM card_entity_refs WHERE scope_key = ?').all(scopeKey)) {
        const cardId = readStringColumn(row, 'card_id'), entityKey = readStringColumn(row, 'entity_key')
        if (cardId !== undefined && entityKey !== undefined) addEntityRef(cardId, entityKey)
      }
    })
    for (const row of activeById.values()) {
      if (!cardToEntityKeys.has(row.id)) for (const ek of entityKeysForRecord(row)) addEntityRef(row.id, ek)
    }
    const mentionsNewEntityCache = new Map<string, boolean>()
    const mentionsNewEntity = (cardId: string): boolean => {
      if (addedKeys.size === 0) return false
      const cached = mentionsNewEntityCache.get(cardId)
      if (cached !== undefined) return cached
      const row = activeById.get(cardId)
      const keys = cardToEntityKeys.get(cardId) ?? (row === undefined ? undefined : entityKeysForRecord(row))
      let matched = false
      if (keys !== undefined) for (const ek of keys) if (addedKeys.has(ek)) { matched = true; break }
      if (!matched && cardToEntityKeys.has(cardId) && row !== undefined) {
        for (const ek of entityKeysForRecord(row)) if (addedKeys.has(ek)) { matched = true; break }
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
      for (const cid of entityToCardIds.get(rk) ?? []) {
        if (suspects.length >= maxResults) break
        tryAdd(activeById.get(cid), true)
      }
    }
    // 2-hop (血缘): 沿 derivedFrom 因果边从旧记录及 1-hop 标疑卡向下追踪最多 2 跳
    const derivedQueue: { readonly id: string; readonly depth: number }[] = [
      { id: oldRecord.id, depth: 0 }, ...hop1Seeds.map(id => ({ id, depth: 0 })),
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
      for (const ek of cardToEntityKeys.get(seedId) ?? []) {
        if (suspects.length >= maxResults) break
        if (retiredKeySet.has(ek) || addedKeys.has(ek) || ek.startsWith('slot:')) continue
        const neighbors = entityToCardIds.get(ek)
        if (neighbors === undefined || neighbors.size === 0 || neighbors.size > maxEntityDegree) continue
        for (const neighborId of neighbors) {
          if (suspects.length >= maxResults) break
          if (neighborId !== seedId) tryAdd(activeById.get(neighborId), false)
        }
      }
    }
    return suspects
  }

  /** 槽位切换时反查同作用域内提及旧实体但未提新实体的其他活跃卡片 ID；传入 `records` 时启用 2-hop 因果闭包。 */
  findStaleSuspectCardIds(
    scopeKey: string, oldRecord: MemoryRecord, newRecord: MemoryRecord, records?: readonly MemoryRecord[],
  ): MemoryId[] {
    if (records !== undefined) return this.findTwoHopStaleSuspectCardIds(scopeKey, oldRecord, newRecord, records)
    const { retiredKeys, addedKeys } = diffTechOrPortKeys(oldRecord, newRecord)
    if (retiredKeys.length === 0) return []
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
          if (cid !== undefined && cid !== oldRecord.id && cid !== newRecord.id && !exempted.has(cid)) suspects.add(memoryId(cid))
        }
      }
      return [...suspects]
    }) ?? []
  }

  /** 在当前可见候选范围内执行双时态过滤后的有界 2-hop 二分图 PPR 扩展召回（零重复 SQLite 打开）。 */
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
        for (const row of prepare('SELECT card_id, eid FROM card_entity_edges').all()) {
          const cardId = readStringColumn(row, 'card_id'), eid = readStringColumn(row, 'eid')
          if (cardId === undefined || eid === undefined) continue
          pushMapArray(cardToEntities, cardId, eid)
          pushMapArray(entityToCards, eid, cardId)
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

  /** 批量保存复合主键 `(card_id, model_fingerprint)` Float32 向量，并在同事务维护模型维度校验。 */
  saveVectors(entries: readonly { id: string; revision: string; vector: readonly number[] }[], fingerprint: string): boolean {
    if (entries.length === 0) return true
    const first = entries[0]
    if (first === undefined || first.vector.length === 0) return false
    const dimensions = first.vector.length
    if (entries.some(entry => entry.vector.length !== dimensions)) return false
    const modelKey = hashString(fingerprint)
    const now = new Date().toISOString()
    return this.withTx('write-create', 'saveVectors', (_db, prepare) => {
      prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`vector_dim:${modelKey}`, String(dimensions))
      const stmt = prepare(`
        INSERT OR REPLACE INTO node_vectors (card_id, revision_hash, model_fingerprint, dimensions, vector, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      for (const item of entries) {
        stmt.run(item.id, hashString(item.revision), modelKey, dimensions, encodeFloat32(item.vector), now)
      }
      return { result: true }
    }) ?? false
  }

  /** 批量加载指定模型指纹下匹配的向量（纯只读零写盘，兼容历史未哈希与新哈希指纹键）。 */
  loadVectorsBatch(candidates: readonly { id: string; revision: string }[], fingerprint: string): Map<string, number[]> {
    const out = new Map<string, number[]>()
    if (candidates.length === 0) return out
    const modelKey = hashString(fingerprint)
    this.withDb('readonly', (_db, prepare) => {
      const dimRow = prepare('SELECT value FROM meta WHERE key = ?').get(`vector_dim:${modelKey}`) as { value?: string } | undefined
      const expectedMetaDim = dimRow?.value !== undefined ? Number.parseInt(dimRow.value, 10) : undefined
      const revRawById = new Map(candidates.map(c => [c.id, c.revision]))
      const revHashById = new Map(candidates.map(c => [c.id, hashString(c.revision)]))
      type NodeVecRow = { card_id: string; revision_hash: string; dimensions: number; vector: Uint8Array }
      this.queryChunkedByIds(
        candidates.map(c => c.id),
        prepare,
        'SELECT card_id, revision_hash, dimensions, vector FROM node_vectors '
          + 'WHERE model_fingerprint IN (?, ?) AND card_id IN (SELECT value FROM json_each(?))',
        (rows) => {
          for (const row of rows as NodeVecRow[]) {
            if (row.revision_hash !== revHashById.get(row.card_id) && row.revision_hash !== revRawById.get(row.card_id)) continue
            if (expectedMetaDim !== undefined && Number.isInteger(expectedMetaDim) && row.dimensions !== expectedMetaDim) continue
            const vec = decodeFloat32(row.vector, row.dimensions)
            if (vec !== undefined) out.set(row.card_id, vec)
          }
        },
        [modelKey, fingerprint],
      )
    })
    return out
  }

  /** 删除单条记忆在 `node_vectors` 中的派生向量（仅在派生库已存在时写入）。 */
  deleteVector(cardId: string): void {
    this.withDb('write-existing', (_db, prepare) => { prepare('DELETE FROM node_vectors WHERE card_id = ?').run(cardId) })
  }

  /** 清空指定嵌入空间指纹下的全部派生向量（维度冲突或模型切换时调用）。 */
  resetVectorModel(fingerprint: string): void {
    const modelKey = hashString(fingerprint)
    this.withTx('write-existing', 'resetVectorModel', (_db, prepare) => {
      prepare('DELETE FROM node_vectors WHERE model_fingerprint IN (?, ?)').run(modelKey, fingerprint)
      prepare('DELETE FROM meta WHERE key = ?').run(`vector_dim:${modelKey}`)
      return { result: undefined }
    })
  }

  /** 写入异步模型展开的语义别名、标签与摘要。 */
  saveModelIndexEntries(entries: readonly MemoryIndexEntry[]): void {
    if (entries.length === 0) return
    this.withTx('write-create', 'saveModelIndexEntries', (_db, prepare) => {
      const stmt = prepare(`
        INSERT OR REPLACE INTO model_index (card_id, revision_hash, summary, aliases_json, tags_json, enriched_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const e of entries) {
        stmt.run(e.id, e.revisionHash, e.summary ?? '', JSON.stringify(e.aliases), JSON.stringify(e.tags), e.enrichedBy, e.updatedAt)
      }
      return { result: undefined }
    })
  }

  /** 读取 `model_index` 表中的模型补充摘要、别名与标签映射。 */
  tryLoadModelIndexMap(allowRecovery = false): Map<string, ModelIndexView> | undefined {
    return this.withReadMissingFallback(allowRecovery, new Map(), (_db, prepare) => {
      const out = new Map<string, ModelIndexView>()
      const rows = prepare(
        'SELECT card_id, revision_hash, summary, aliases_json, tags_json, enriched_by FROM model_index',
      ).all() as ModelIndexDbRow[]
      for (const row of rows) {
        out.set(row.card_id, {
          revisionHash: row.revision_hash,
          summary: row.summary,
          aliases: parseJsonStringArray(row.aliases_json, (err) => { reportMemoryUnexpectedFallback(`model_index corrupt aliases_json (${row.card_id})`, err) }),
          tags: parseJsonStringArray(row.tags_json, (err) => { reportMemoryUnexpectedFallback(`model_index corrupt tags_json (${row.card_id})`, err) }),
          enrichedBy: row.enriched_by === 'llm' ? 'llm' : 'heuristic',
        })
      }
      return out
    })
  }

  /** 严格只读加载 `model_index` 映射，只读受阻时回退为空映射。 */
  loadModelIndexMap(): Map<string, ModelIndexView> {
    return this.tryLoadModelIndexMap(false) ?? new Map<string, ModelIndexView>()
  }

  /** 读取 `retrieval_stats` 派生使用统计（纯只读零写盘）。 */
  loadRetrievalStats(
    cardIds?: readonly MemoryId[],
  ): Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string; readonly utilityScore: number }> {
    const out = new Map<MemoryId, { readonly count: number; readonly lastRetrievedAt: string; readonly utilityScore: number }>()
    type StatsRow = { card_id: string; retrieval_count: number; last_retrieved_at: string; utility_score: number }
    const addRows = (rows: readonly StatsRow[]) => {
      for (const row of rows) {
        out.set(row.card_id as MemoryId, {
          count: typeof row.retrieval_count === 'number' && Number.isFinite(row.retrieval_count) ? Math.max(0, Math.trunc(row.retrieval_count)) : 0,
          lastRetrievedAt: row.last_retrieved_at,
          utilityScore: typeof row.utility_score === 'number' && Number.isFinite(row.utility_score) ? row.utility_score : 0,
        })
      }
    }
    this.withDb('readonly', (_db, prepare) => {
      if (cardIds === undefined) {
        addRows(prepare('SELECT card_id, retrieval_count, last_retrieved_at, utility_score FROM retrieval_stats').all() as StatsRow[])
      } else if (cardIds.length > 0) {
        this.queryChunkedByIds(
          cardIds,
          prepare,
          'SELECT card_id, retrieval_count, last_retrieved_at, utility_score '
            + 'FROM retrieval_stats WHERE card_id IN (SELECT value FROM json_each(?))',
          (rows) => { addRows(rows as StatsRow[]) },
        )
      }
    })
    return out
  }

  /** 原子记录只读检索统计并按 `MAX(existing, baseUseCount) + 1` 自增，返回更新后统计快照。 */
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
    this.withTx('write-create', 'recordRetrievalStats', (_db, prepare) => {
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
        if (row !== undefined) out.set(item.id, { count: row.retrieval_count, lastRetrievedAt: row.last_retrieved_at })
      }
      return { result: undefined }
    })
    return out
  }

  /** 调整单条或多条记忆在派生统计中的效用分（供 MemoHarness 反馈校准使用；不伪造最后检索时间）。 */
  updateRetrievalUtility(cardIds: readonly MemoryId[], delta: number, floor = -5.0): RuntimeDbWriteStatus {
    if (cardIds.length === 0 || !Number.isFinite(delta) || delta === 0) return 'ok'
    if (this.closed) return 'closed'
    const boundedFloor = Number.isFinite(floor) ? Math.max(-5.0, Math.min(0, floor)) : -5.0
    const roundedDelta = Math.round(delta * 10_000) / 10_000
    if (roundedDelta === 0) return 'ok'
    const effectiveFloor = roundedDelta < 0 && boundedFloor > -5.0 ? boundedFloor : -5.0
    const initialScore = Math.max(effectiveFloor, Math.min(10.0, roundedDelta))
    return this.withTx('write-create', 'updateRetrievalUtility', (_db, prepare) => {
      const stmt = prepare(`
        INSERT INTO retrieval_stats (card_id, retrieval_count, last_retrieved_at, utility_score)
        VALUES (?, 0, '', ?)
        ON CONFLICT(card_id) DO UPDATE SET
          utility_score = CASE
            WHEN ? < 0 AND ? > -5.0 AND retrieval_stats.utility_score <= ? THEN retrieval_stats.utility_score
            ELSE MAX(?, MIN(10.0, ROUND(retrieval_stats.utility_score + ?, 4)))
          END
      `)
      for (const id of cardIds) {
        stmt.run(id, initialScore, roundedDelta, effectiveFloor, effectiveFloor, effectiveFloor, roundedDelta)
      }
      return { result: 'ok' as const }
    }) ?? 'error'
  }

  /** 读取 `belief_states` 表持久化的演化信念状态（纯只读零写盘）。 */
  loadBeliefStates(cardIds?: readonly MemoryId[]): Map<MemoryId, MemoryBeliefState> {
    const out = new Map<MemoryId, MemoryBeliefState>()
    if (!evictPooledHandleIfMissing(this.dbPath)) return out
    if (cardIds !== undefined && cardIds.length === 0) return out
    type BeliefRow = { card_id: string; belief_json: string }
    const parseAndAdd = (rows: readonly BeliefRow[]): void => {
      for (const row of rows) {
        try {
          out.set(row.card_id as MemoryId, parseBeliefState(JSON.parse(row.belief_json)))
        } catch (error) {
          if (!(error instanceof SyntaxError)) this.recordPersistenceError('loadBeliefStates', error)
        }
      }
    }
    this.withDb('readonly', (_db, prepare) => {
      if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'belief_states'").get() === undefined) return
      if (cardIds === undefined) {
        parseAndAdd(prepare('SELECT card_id, belief_json FROM belief_states').all() as BeliefRow[])
      } else {
        this.queryChunkedByIds(
          cardIds,
          prepare,
          'SELECT card_id, belief_json FROM belief_states WHERE card_id IN (SELECT value FROM json_each(?))',
          (rows) => { parseAndAdd(rows as BeliefRow[]) },
        )
      }
    }, 'loadBeliefStates')
    return out
  }

  /** 写入或更新单条记忆的演化信念状态。 */
  upsertBeliefState(cardId: MemoryId, belief: MemoryBeliefState, updatedAt?: string): boolean {
    return this.upsertBeliefStatesBatch([{ cardId, belief, ...pickDefined({ updatedAt }) }])
  }

  /** 批量写入或更新多条记忆的演化信念状态。 */
  upsertBeliefStatesBatch(
    entries: readonly { readonly cardId: MemoryId; readonly belief: MemoryBeliefState; readonly updatedAt?: string }[],
  ): boolean {
    if (entries.length === 0) return true
    const normalized: { readonly cardId: MemoryId; readonly json: string; readonly updatedAt: string }[] = []
    const fallbackNow = new Date().toISOString()
    for (const entry of entries) {
      try {
        const valid = parseBeliefState(entry.belief)
        normalized.push({ cardId: entry.cardId, json: JSON.stringify(valid), updatedAt: entry.updatedAt ?? valid.updatedAt ?? fallbackNow })
      } catch (error) {
        this.recordPersistenceError('upsertBeliefStatesBatch', error)
        return false
      }
    }
    return this.withTx('write-create', 'upsertBeliefStatesBatch', (_db, prepare) => {
      const stmt = prepare('INSERT OR REPLACE INTO belief_states (card_id, belief_json, updated_at) VALUES (?, ?, ?)')
      for (const item of normalized) stmt.run(item.cardId, item.json, item.updatedAt)
      return { result: true }
    }) === true
  }

  /** 读取 `meta` 表任意键（纯只读零写盘）。 */
  getMetaValue(key: string): string | undefined {
    return this.withDb('readonly', (_db, prepare) => {
      const row = prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
      return typeof row?.value === 'string' ? row.value : undefined
    })
  }

  /** 写入 `meta` 表任意键（仅在允许落盘的非只读路径调用）。 */
  setMetaValue(key: string, value: string): boolean {
    return this.withDb('write-create', (_db, prepare) => {
      prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
      return true
    }, 'setMetaValue') ?? false
  }

  /** 申请跨进程工作区/全局级后台巩固单飞租约（带单调递增 `fencing_token`）。 */
  acquireConsolidationLease(scopeKey: string, ownerId: string, ttlMs = 60_000, nowMs = Date.now()): ConsolidationLeaseReceipt | undefined {
    return this.withTx<ConsolidationLeaseReceipt | undefined>('write-create', 'acquireConsolidationLease', (_db, prepare) => {
      const existing = prepare('SELECT fencing_token, owner_id, expires_at_ms FROM consolidation_leases WHERE scope_key = ?')
        .get(scopeKey) as LeaseRow | undefined
      if (existing !== undefined && existing.expires_at_ms > nowMs && existing.owner_id !== ownerId) {
        return { result: undefined, rollback: true }
      }
      const nextToken = (existing?.fencing_token ?? 0) + 1
      const expiresAtMs = nowMs + ttlMs
      prepare(`
        INSERT OR REPLACE INTO consolidation_leases (scope_key, fencing_token, owner_pid, owner_id, expires_at_ms)
        VALUES (?, ?, ?, ?, ?)
      `).run(scopeKey, nextToken, process.pid, ownerId, expiresAtMs)
      return { result: { scopeKey, fencingToken: nextToken, ownerId, expiresAtMs } }
    })
  }

  /** 校验当前租约 `fencing_token` 仍有效且未被他进程抢占。 */
  isConsolidationLeaseValid(receipt: ConsolidationLeaseReceipt, nowMs = Date.now()): boolean {
    return this.withReadOrRecover(true, (_db, prepare) => {
      const row = prepare('SELECT fencing_token, owner_id, expires_at_ms FROM consolidation_leases WHERE scope_key = ?')
        .get(receipt.scopeKey) as LeaseRow | undefined
      return row !== undefined && row.fencing_token === receipt.fencingToken
        && row.owner_id === receipt.ownerId && row.expires_at_ms > nowMs
    }) ?? false
  }

  /** 释放已完成的巩固租约（仅释放匹配 fencing_token 的本方租约；若库已关闭则安全跳过）。 */
  releaseConsolidationLease(receipt: ConsolidationLeaseReceipt): void {
    if (this.closed) return
    this.withDb('write-existing', (_db, prepare) => {
      prepare('DELETE FROM consolidation_leases WHERE scope_key = ? AND fencing_token = ? AND owner_id = ?')
        .run(receipt.scopeKey, receipt.fencingToken, receipt.ownerId)
    })
  }

  /** 子代理追加记忆提案至隔离提案箱 Outbox（严禁直写真源）；返回是否真正持久落盘。 */
  enqueueSubagentProposal(record: Omit<SubagentProposalRecord, 'status'>): boolean {
    return this.withDb('write-create', (_db, prepare) => {
      prepare(`
        INSERT OR REPLACE INTO subagent_proposals
        (proposal_id, root_session_id, subagent_session_id, workspace_id, base_commit_seq, trust_tier, tainted, status, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        record.proposalId, record.rootSessionId, record.subagentSessionId, record.workspaceId ?? null,
        record.baseCommitSeq, record.trustTier, record.tainted ? 1 : 0, record.payloadJson, record.createdAt,
      )
      return true
    }) === true
  }

  /** 列出主会话待结算的子代理提案（写路径前置读，允许脏 WAL 自动恢复）。 */
  listPendingSubagentProposals(rootSessionId: string): SubagentProposalRecord[] {
    return this.withReadOrRecover(true, (_db, prepare) => {
      const rows = prepare(
        'SELECT proposal_id, root_session_id, subagent_session_id, workspace_id, base_commit_seq, '
        + 'trust_tier, tainted, status, payload_json, created_at '
        + "FROM subagent_proposals WHERE root_session_id = ? AND status = 'pending' ORDER BY created_at ASC",
      ).all(rootSessionId) as SubagentProposalRow[]
      return rows.map(row => ({
        proposalId: row.proposal_id,
        rootSessionId: row.root_session_id,
        subagentSessionId: row.subagent_session_id,
        ...pickDefined({ workspaceId: row.workspace_id ?? undefined }),
        baseCommitSeq: row.base_commit_seq,
        trustTier: row.trust_tier as MemoryTrustTier,
        tainted: row.tainted === 1,
        status: row.status as SubagentProposalRecord['status'],
        payloadJson: row.payload_json,
        createdAt: row.created_at,
      }))
    }) ?? []
  }

  /** 标记子代理提案已结算/弃权/拒绝。 */
  markSubagentProposalStatus(proposalId: string, status: SubagentProposalRecord['status']): void {
    this.withDb('write-existing', (_db, prepare) => {
      prepare('UPDATE subagent_proposals SET status = ? WHERE proposal_id = ?').run(status, proposalId)
    })
  }

  /** 返回当前实例对应的派生 SQLite 绝对文件路径。 */
  getDbPath(): string { return this.dbPath }

  /** 同步关闭当前路径在进程连接池中的 SQLite 句柄并清空内存二分图缓存，确保 Windows 零残留文件锁。 */
  close(): void {
    this.closed = true
    this.graphCache = undefined
    closeRuntimeDb(this.dbPath)
  }
}

/** 基于 `MemoryRuntimeDb` 构建兼容只读回退旧向量库的 `VectorCacheLike` 适配器。 */
export function createRuntimeVectorCache(runtimeDb: MemoryRuntimeDb, legacyVectorPath?: string): VectorCacheLike {
  let closed = false
  const isDisposed = () => closed || runtimeDb.isClosed()
  const withLegacy = <T>(readOnly: boolean, fn: (vc: VectorCache) => T): T | undefined => {
    if (isDisposed() || legacyVectorPath === undefined || !existsSync(legacyVectorPath)) return undefined
    // Per-load strictly read-only handle avoids -wal/-shm creation in Plan-mode and Windows file-lock conflicts.
    const vc = new VectorCache(legacyVectorPath, readOnly ? { readOnly: true } : undefined)
    try { return fn(vc) } finally { vc.close() }
  }
  return {
    load(keys, fingerprint) {
      if (isDisposed() || keys.length === 0) return new Map()
      const loaded = runtimeDb.loadVectorsBatch(keys, fingerprint)
      if (loaded.size < keys.length) {
        const missed = keys.filter(item => !loaded.has(item.id))
        const legacyHits = withLegacy(true, r => r.load(missed, fingerprint))
        if (legacyHits !== undefined) for (const [id, vec] of legacyHits.entries()) loaded.set(id, vec)
      }
      return loaded
    },
    saveEmbeddings: (entries, fingerprint) => (isDisposed() ? false : runtimeDb.saveVectors(entries, fingerprint)),
    saveEmbedding: (id, revision, fingerprint, vector) =>
      (isDisposed() ? false : runtimeDb.saveVectors([{ id, revision, vector }], fingerprint)),
    deleteEmbedding(id) {
      if (isDisposed()) return
      runtimeDb.deleteVector(id); withLegacy(false, (w) => { w.deleteEmbedding(id) })
    },
    resetModel(fingerprint) {
      if (isDisposed()) return
      runtimeDb.resetVectorModel(fingerprint); withLegacy(false, (w) => { w.resetModel(fingerprint) })
    },
    close() { closed = true },
  }
}
