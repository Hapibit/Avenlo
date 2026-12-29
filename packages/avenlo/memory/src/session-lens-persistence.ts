/** 会话记忆透镜（full/workspace/incognito）在既有 `avenlo-core.sqlite` `memory_meta` 表上的有界持久化。 */
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AvenloCoreDbService } from './core-db.ts'
import type { SessionMemoryLens, SessionMemoryPolicy } from './types.ts'

const SESSION_LENS_META_PREFIX = 'session_lens:'
const MAX_PERSISTED_SESSION_LENSES = 512

/** 会话策略注册表持久化会话记忆透镜所需的最小依赖。 */
export interface SessionLensPersistence {
  readonly coreDb: AvenloCoreDbService
  readonly onError?: (error: unknown) => void
}

function isValidSessionLens(value: unknown): value is SessionMemoryLens {
  return value === 'full' || value === 'workspace' || value === 'incognito'
}

/**
 * 从 `avenlo-core.sqlite` 的 `memory_meta` 读取已持久化的会话记忆透镜。
 * 缺失表、旧版本数据或损坏行均安全忽略；`full` 不落盘，避免无意义写入。
 * @param coreDb - 核心 SQLite 服务。
 * @returns 会话 ID 到非 `full` 透镜的映射。
 */
export function loadPersistedSessionLenses(coreDb: AvenloCoreDbService): Map<SessionId, SessionMemoryLens> {
  const rows = coreDb.withRead((_db, prepare) => {
    if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'").get() === undefined) {
      return [] as { key?: string; value?: string }[]
    }
    return prepare("SELECT key, value FROM memory_meta WHERE key LIKE 'session_lens:%' ORDER BY rowid ASC").all()
  }, [] as { key?: string; value?: string }[])
  const lenses = new Map<SessionId, SessionMemoryLens>()
  for (const row of rows) {
    if (typeof row.key !== 'string' || typeof row.value !== 'string' || !isValidSessionLens(row.value)) continue
    if (!row.key.startsWith(SESSION_LENS_META_PREFIX)) continue
    const sessionId = row.key.slice(SESSION_LENS_META_PREFIX.length)
    if (sessionId.length > 0 && row.value !== 'full') lenses.set(SessionId(sessionId), row.value)
  }
  return lenses
}

/**
 * 将单个会话记忆透镜持久化到 `memory_meta`（每会话独立键，避免整表读改写竞争）。
 * `full` 删除既有记录；其他值原子写入并对历史键做有界淘汰。
 * @param coreDb - 核心 SQLite 服务。
 * @param sessionId - 会话标识。
 * @param lens - 目标记忆透镜。
 */
export function persistSessionLens(coreDb: AvenloCoreDbService, sessionId: SessionId, lens: SessionMemoryLens): void {
  const key = `${SESSION_LENS_META_PREFIX}${sessionId}`
  coreDb.withImmediateTx((_db, prepare) => {
    if (lens === 'full') {
      prepare('DELETE FROM memory_meta WHERE key = ?').run(key)
      return
    }
    prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)').run(key, lens)
    const stale = prepare("SELECT key FROM memory_meta WHERE key LIKE 'session_lens:%' ORDER BY rowid DESC LIMIT -1 OFFSET ?")
      .all(MAX_PERSISTED_SESSION_LENSES) as { key?: string }[]
    for (const row of stale) {
      if (typeof row.key === 'string') prepare('DELETE FROM memory_meta WHERE key = ?').run(row.key)
    }
  })
}

/**
 * 尝试持久化会话记忆透镜；落盘失败仅回调诊断信息，不阻断当前进程内的即时隐私滤镜。
 * @param coreDb - 核心 SQLite 服务。
 * @param sessionId - 会话标识。
 * @param lens - 目标记忆透镜。
 * @param onError - 可选错误回调。
 */
export function persistSessionLensSafely(
  coreDb: AvenloCoreDbService,
  sessionId: SessionId,
  lens: SessionMemoryLens,
  onError?: (error: unknown) => void,
): void {
  try {
    persistSessionLens(coreDb, sessionId, lens)
  } catch (error: unknown) {
    onError?.(error)
  }
}

/**
 * 合并内存会话策略与已持久化的会话记忆透镜：内存显式非 `full` 透镜优先，否则沿用持久化透镜并保留静默项。
 * @param policy - 当前内存会话策略。
 * @param persistedLens - 已持久化透镜（可选）。
 * @returns 实际生效的会话记忆策略。
 */
export function resolveSessionPolicy(
  policy: SessionMemoryPolicy,
  persistedLens: SessionMemoryLens | undefined,
): SessionMemoryPolicy {
  if (persistedLens === undefined || persistedLens === 'full' || policy.lens !== 'full') return policy
  return { lens: persistedLens, mutedIds: policy.mutedIds }
}
