/**
 * 跨面关系成长轻量只读计量读取器：
 * - 从共享 `avenlo-core.sqlite` 读取 `qq_chat_messages`、`companion_rhythm_days`、`memories` 与 `memory_cues`；
 * - 严格执行 QQ 主人身份墙（`im_identities.is_owner = 1`），表缺失或库关闭时 Fail-Closed 返回全 0；
 * - 内置 TTL 缓存与手动失效钩子，避免每回合重复全表扫描。
 */
import type { CompanionCoreDb } from './core-db-client.ts'
import { hasVerifiedQqOwner, inspectCoreTables } from './cross-surface-sanitize.ts'
import { isRecord, localDay } from './shared.ts'

/** 跨面关系成长计量快照（供 `computeRelationshipSummary` 使用）。 */
export interface CrossSurfaceRelationshipMetrics {
  readonly activeInteractionDays: number
  readonly qqInteractionCount: number
  readonly voiceInteractionCount: number
}

const ZERO_METRICS: CrossSurfaceRelationshipMetrics = {
  activeInteractionDays: 0,
  qqInteractionCount: 0,
  voiceInteractionCount: 0,
}

const RELATIONSHIP_CORE_TABLES = [
  'im_identities',
  'qq_chat_messages',
  'companion_rhythm_days',
  'memories',
  'memory_cues',
] as const

const DAY_SCAN_LIMIT = 5_000
const DEFAULT_METRICS_TTL_MS = 60_000

function recordLocalDay(target: Set<string>, raw: unknown): void {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    target.add(localDay(raw))
    return
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim()
    if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
      target.add(trimmed)
      return
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) target.add(localDay(parsed))
  }
}

function isVoiceMemoryPayload(payload: Record<string, unknown>): boolean {
  const source = payload['source']
  if (isRecord(source)) {
    if (source['kind'] === 'avenlo-voice' || source['form'] === 'voice-final') return true
    if (typeof source['sessionId'] === 'string' && source['sessionId'].startsWith('avenlo-pet:voice:')) return true
  }
  const tags = payload['tags']
  if (Array.isArray(tags) && (tags.includes('voice') || tags.includes('avenlo-voice') || tags.includes('voice-final'))) {
    return true
  }
  return false
}

/**
 * 从 `CompanionCoreDb` 只读汇总跨面关系成长指标；任何缺表、关闭或损坏行均安全降级为 0。
 * @param db - 核心 SQLite 数据库客户端。
 * @param onError - 可选异常诊断回调。
 */
export function readCrossSurfaceRelationshipMetrics(
  db: CompanionCoreDb,
  onError?: (error: unknown) => void,
): CrossSurfaceRelationshipMetrics {
  if (db.isClosed()) return ZERO_METRICS
  try {
    return db.withRead((_db, prepare) => {
      const tables = inspectCoreTables(prepare, RELATIONSHIP_CORE_TABLES)
      if (tables.size === 0) return ZERO_METRICS

      const activeDays = new Set<string>()
      let qqInteractionCount = 0
      let voiceInteractionCount = 0

      if (hasVerifiedQqOwner(prepare, tables)) {
        const countRow = prepare(
          "SELECT COUNT(1) AS cnt FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in'",
        ).get() as { cnt?: unknown } | undefined
        if (typeof countRow?.cnt === 'number' && Number.isFinite(countRow.cnt) && countRow.cnt > 0) {
          qqInteractionCount = Math.trunc(countRow.cnt)
        }
        const dayRows = prepare(
          "SELECT created_at FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in' ORDER BY created_at DESC LIMIT ?",
        ).all(DAY_SCAN_LIMIT)
        for (const row of dayRows) {
          if (isRecord(row)) recordLocalDay(activeDays, row['created_at'])
        }
      }

      if (tables.has('companion_rhythm_days')) {
        const rhythmRows = prepare('SELECT day FROM companion_rhythm_days ORDER BY day DESC LIMIT ?').all(DAY_SCAN_LIMIT)
        for (const row of rhythmRows) {
          if (isRecord(row)) recordLocalDay(activeDays, row['day'])
        }
      }

      if (tables.has('memories')) {
        const memRows = prepare(
          "SELECT updated_at, payload_json FROM memories WHERE status = 'active' AND scope_kind = 'global' AND category != 'ai_background' ORDER BY updated_at DESC LIMIT ?",
        ).all(DAY_SCAN_LIMIT)
        for (const row of memRows) {
          if (!isRecord(row)) continue
          let payload: Record<string, unknown> | undefined
          if (typeof row['payload_json'] === 'string' && row['payload_json'].trim().length > 0) {
            try {
              const parsed: unknown = JSON.parse(row['payload_json'])
              if (isRecord(parsed)) payload = parsed
            } catch (error: unknown) {
              onError?.(error)
            }
          }
          if (payload !== undefined) {
            const source = payload['source']
            if (isRecord(source) && source['nature'] === 'fictional') continue
            recordLocalDay(activeDays, payload['createdAt'] ?? row['updated_at'])
            if (isVoiceMemoryPayload(payload)) voiceInteractionCount += 1
          } else {
            recordLocalDay(activeDays, row['updated_at'])
          }
        }
      }

      if (tables.has('memory_cues')) {
        const cueRow = prepare(
          "SELECT COUNT(1) AS cnt FROM memory_cues WHERE session_id LIKE 'avenlo-pet:voice:%'",
        ).get() as { cnt?: unknown } | undefined
        if (typeof cueRow?.cnt === 'number' && Number.isFinite(cueRow.cnt) && cueRow.cnt > 0) {
          voiceInteractionCount += Math.trunc(cueRow.cnt)
        }
      }

      return {
        activeInteractionDays: activeDays.size,
        qqInteractionCount,
        voiceInteractionCount,
      }
    }, ZERO_METRICS)
  } catch (error: unknown) {
    onError?.(error)
    return ZERO_METRICS
  }
}

/** 创建带 TTL 与显式失效钩子的跨面关系成长计量只读缓存器。 */
export function createCachedCrossSurfaceMetricsReader(
  db: CompanionCoreDb,
  ttlMs = DEFAULT_METRICS_TTL_MS,
): {
  read(now?: number): CrossSurfaceRelationshipMetrics
  invalidate(): void
} {
  let cached: { readonly stamp: string; readonly fetchedAt: number; readonly value: CrossSurfaceRelationshipMetrics } | undefined
  return {
    read(now = Date.now()): CrossSurfaceRelationshipMetrics {
      const safeNow = Number.isFinite(now) ? now : Date.now()
      const stamp = db.isClosed() ? '' : db.getChangeStamp()
      if (
        cached !== undefined
        && cached.stamp === stamp
        && safeNow >= cached.fetchedAt
        && safeNow - cached.fetchedAt < ttlMs
      ) {
        return cached.value
      }
      const value = readCrossSurfaceRelationshipMetrics(db)
      cached = { stamp, fetchedAt: safeNow, value }
      return value
    },
    invalidate(): void {
      cached = undefined
    },
  }
}
