/** 每会话忽略记忆 ID 集合在 `avenlo-core.sqlite` `memory_meta` 表上的有界持久化。 */
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AvenloCoreDbService } from './core-db.ts'
import { memoryId } from './durable.ts'
import type { MemoryId } from './types.ts'

const SESSION_MUTED_META_PREFIX = 'session_muted:'
const MAX_PERSISTED_SESSION_MUTED = 512
/** 单会话允许保留的忽略记忆条目上限。 */
export const MAX_MUTED_RECORDS_PER_SESSION = 128

/** 会话策略注册表持久化每会话忽略列表所需的最小依赖。 */
export interface SessionLensPersistence {
  readonly coreDb: AvenloCoreDbService
  readonly onError?: (error: unknown) => void
}

function normalizePersistedMutedIds(rawIds: readonly unknown[]): MemoryId[] {
  const deduped: MemoryId[] = []
  const seen = new Set<string>()
  for (const item of rawIds) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    deduped.push(memoryId(item))
  }
  return deduped.length > MAX_MUTED_RECORDS_PER_SESSION
    ? deduped.slice(deduped.length - MAX_MUTED_RECORDS_PER_SESSION)
    : deduped
}

/**
 * 从 `avenlo-core.sqlite` 的 `memory_meta` 读取已持久化的每会话忽略记忆 ID 集合。
 * 缺失表、旧版本数据或损坏 JSON 行均安全跳过；空集合不占位。
 * @param coreDb - 核心 SQLite 服务。
 * @param onError - 可选解析失败诊断回调。
 * @returns 会话 ID 到忽略记忆 ID 集合的映射。
 */
export function loadPersistedSessionMutedIds(
  coreDb: AvenloCoreDbService,
  onError?: (error: unknown) => void,
): Map<SessionId, Set<MemoryId>> {
  const rows = coreDb.withRead((_db, prepare) => {
    if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() === undefined) {
      return [] as { key?: string; value?: string }[]
    }
    return prepare("SELECT key, value FROM memory_meta WHERE key LIKE 'session_muted:%' ORDER BY rowid ASC").all()
  }, [] as { key?: string; value?: string }[])
  const mutedBySession = new Map<SessionId, Set<MemoryId>>()
  for (const row of rows) {
    if (typeof row.key !== 'string' || typeof row.value !== 'string' || !row.key.startsWith(SESSION_MUTED_META_PREFIX)) continue
    const sessionId = row.key.slice(SESSION_MUTED_META_PREFIX.length)
    if (sessionId.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(row.value)
      if (!Array.isArray(parsed)) continue
      const normalized = normalizePersistedMutedIds(parsed)
      if (normalized.length > 0) mutedBySession.set(SessionId(sessionId), new Set(normalized))
    } catch (error: unknown) {
      onError?.(error)
    }
  }
  return mutedBySession
}

/**
 * 将单个会话的忽略记忆 ID 列表原子持久化到 `memory_meta`（空列表删除键，超容量按 LRU 淘汰最旧会话键）。
 * @param coreDb - 核心 SQLite 服务。
 * @param sessionId - 会话标识。
 * @param mutedIds - 当前已忽略的记忆条目 ID 列表。
 */
export function persistSessionMutedIds(
  coreDb: AvenloCoreDbService,
  sessionId: SessionId,
  mutedIds: readonly MemoryId[],
): void {
  const key = `${SESSION_MUTED_META_PREFIX}${sessionId}`
  const normalized = normalizePersistedMutedIds(mutedIds)
  coreDb.withImmediateTx((_db, prepare) => {
    if (normalized.length === 0) {
      prepare('DELETE FROM memory_meta WHERE key = ?').run(key)
      return
    }
    prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(normalized))
    const stale = prepare("SELECT key FROM memory_meta WHERE key LIKE 'session_muted:%' ORDER BY rowid DESC LIMIT -1 OFFSET ?")
      .all(MAX_PERSISTED_SESSION_MUTED) as { key?: string }[]
    for (const row of stale) {
      if (typeof row.key === 'string') prepare('DELETE FROM memory_meta WHERE key = ?').run(row.key)
    }
  })
}

/**
 * 尝试持久化会话忽略记忆列表；落盘失败仅回调诊断信息，不阻断当前进程内的即时屏蔽。
 * @param coreDb - 核心 SQLite 服务。
 * @param sessionId - 会话标识。
 * @param mutedIds - 当前已忽略的记忆条目 ID 列表。
 * @param onError - 可选错误回调。
 */
export function persistSessionMutedIdsSafely(
  coreDb: AvenloCoreDbService,
  sessionId: SessionId,
  mutedIds: readonly MemoryId[],
  onError?: (error: unknown) => void,
): void {
  try {
    persistSessionMutedIds(coreDb, sessionId, mutedIds)
  } catch (error: unknown) {
    onError?.(error)
  }
}
