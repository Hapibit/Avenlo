/**
 * 跨面关系成长计量与持久单调累计水位线读取器：
 * - 从共享 `avenlo-core.sqlite` 读取 `memories`（长期活跃共享记忆总数，不受 12 条 / 7 天摘要窗限制）、
 *   `qq_chat_messages`、`companion_rhythm_days`、`memory_cues` 与 `companion_kv`；
 * - 在 `companion_kv` 的 `avenlo_relationship_cumulative_v1` 维护单调累计高水位，彻底消除 7 天窗 / 200 条滚动清理倒扣分，
 *   并按 `memory_cues` 与 `memories` 去重取高水位杜绝语音双计；
 * - 严格执行 QQ 主人身份墙（`im_identities.is_owner = 1`），表缺失或库关闭时 Fail-Closed 返回全 0；
 * - 内置 TTL 与变更指纹缓存及手动失效钩子，避免每回合重复全表扫描。
 */
import type { StatementSync } from 'node:sqlite'
import type { CompanionCoreDb } from './core-db-client.ts'
import { hasVerifiedQqOwner, inspectCoreTables } from './cross-surface-sanitize.ts'
import type { AvenloCoreDbReadOnlyPort } from './service-contracts.ts'
import { isRecord, localDay } from './shared.ts'

/** `companion_kv` 中持久保存跨面关系累计高水位的键名。 */
export const RELATIONSHIP_CUMULATIVE_KV_KEY = 'avenlo_relationship_cumulative_v1'

/** 跨面关系成长计量快照（供 `computeRelationshipSummary` 使用）。 */
export interface CrossSurfaceRelationshipMetrics {
  readonly activeInteractionDays: number
  readonly desktopChatTurns: number
  readonly qqInteractionCount: number
  readonly voiceInteractionCount: number
  readonly sharedMemoryCount: number
}

const ZERO_METRICS: CrossSurfaceRelationshipMetrics = {
  activeInteractionDays: 0,
  desktopChatTurns: 0,
  qqInteractionCount: 0,
  voiceInteractionCount: 0,
  sharedMemoryCount: 0,
}

const RELATIONSHIP_CORE_TABLES = [
  'companion_kv',
  'im_identities',
  'qq_chat_messages',
  'companion_rhythm_days',
  'memories',
  'memory_cues',
] as const

const DAY_SCAN_LIMIT = 5_000
const DEFAULT_METRICS_TTL_MS = 60_000
const MAX_RECENT_ACTIVE_DAYS = 400
const MAX_SEEN_VOICE_CUE_IDS = 512
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u

interface RelationshipCumulativeRecord {
  readonly activeDayCount: number
  readonly archivedActiveDayCount: number
  readonly recentActiveDays: readonly string[]
  readonly desktopChatTurns: number
  readonly qqOwnerInCount: number
  readonly lastQqMessageId: number
  readonly voiceCueCount: number
  readonly voiceCueCumulative: number
  readonly seenVoiceCueIds: readonly string[]
  readonly updatedAt: number
}

const EMPTY_CUMULATIVE_RECORD: RelationshipCumulativeRecord = {
  activeDayCount: 0,
  archivedActiveDayCount: 0,
  recentActiveDays: [],
  desktopChatTurns: 0,
  qqOwnerInCount: 0,
  lastQqMessageId: 0,
  voiceCueCount: 0,
  voiceCueCumulative: 0,
  seenVoiceCueIds: [],
  updatedAt: 0,
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function parseCumulativeRecord(raw: unknown): RelationshipCumulativeRecord {
  if (typeof raw !== 'string' || raw.trim().length === 0) return EMPTY_CUMULATIVE_RECORD
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return EMPTY_CUMULATIVE_RECORD
  }
  if (!isRecord(parsed)) return EMPTY_CUMULATIVE_RECORD

  const daySet = new Set<string>()
  const rawDays = Array.isArray(parsed['recentActiveDays']) ? parsed['recentActiveDays'] : []
  for (const item of rawDays) {
    if (typeof item === 'string' && DATE_KEY_RE.test(item)) daySet.add(item)
  }
  const sortedDays = [...daySet].sort()
  let archivedActiveDayCount = nonNegInt(parsed['archivedActiveDayCount'])
  const recentActiveDays = sortedDays.length > MAX_RECENT_ACTIVE_DAYS
    ? (archivedActiveDayCount += sortedDays.length - MAX_RECENT_ACTIVE_DAYS, sortedDays.slice(-MAX_RECENT_ACTIVE_DAYS))
    : sortedDays
  const activeDayCount = Math.max(
    nonNegInt(parsed['activeDayCount']),
    archivedActiveDayCount + recentActiveDays.length,
  )

  const seenVoiceCueIds: string[] = []
  const seenVoiceSet = new Set<string>()
  const rawVoiceIds = Array.isArray(parsed['seenVoiceCueIds']) ? parsed['seenVoiceCueIds'] : []
  for (const item of rawVoiceIds) {
    if (typeof item === 'string' && item.trim().length > 0 && !seenVoiceSet.has(item)) {
      seenVoiceSet.add(item)
      seenVoiceCueIds.push(item)
    }
  }
  const boundedVoiceIds = seenVoiceCueIds.length > MAX_SEEN_VOICE_CUE_IDS
    ? seenVoiceCueIds.slice(-MAX_SEEN_VOICE_CUE_IDS)
    : seenVoiceCueIds
  const voiceCueCumulative = Math.max(nonNegInt(parsed['voiceCueCumulative']), boundedVoiceIds.length)
  const voiceCueCount = Math.max(nonNegInt(parsed['voiceCueCount']), voiceCueCumulative)

  return {
    activeDayCount,
    archivedActiveDayCount,
    recentActiveDays,
    desktopChatTurns: nonNegInt(parsed['desktopChatTurns']),
    qqOwnerInCount: nonNegInt(parsed['qqOwnerInCount']),
    lastQqMessageId: nonNegInt(parsed['lastQqMessageId']),
    voiceCueCount,
    voiceCueCumulative,
    seenVoiceCueIds: boundedVoiceIds,
    updatedAt: nonNegInt(parsed['updatedAt']),
  }
}

function mergeActiveDays(
  prev: Pick<RelationshipCumulativeRecord, 'activeDayCount' | 'archivedActiveDayCount' | 'recentActiveDays'>,
  observedDays: Iterable<string>,
): {
  readonly activeDayCount: number
  readonly archivedActiveDayCount: number
  readonly recentActiveDays: readonly string[]
} {
  const merged = new Set<string>(prev.recentActiveDays)
  const retentionFloor = prev.archivedActiveDayCount > 0 && prev.recentActiveDays.length > 0
    ? prev.recentActiveDays[0]
    : undefined
  for (const day of observedDays) {
    if (!DATE_KEY_RE.test(day)) continue
    if (retentionFloor !== undefined && day < retentionFloor) continue
    merged.add(day)
  }
  const sorted = [...merged].sort()
  let archivedActiveDayCount = prev.archivedActiveDayCount
  let recentActiveDays = sorted
  if (sorted.length > MAX_RECENT_ACTIVE_DAYS) {
    const overflow = sorted.length - MAX_RECENT_ACTIVE_DAYS
    archivedActiveDayCount += overflow
    recentActiveDays = sorted.slice(overflow)
  }
  const activeDayCount = Math.max(prev.activeDayCount, archivedActiveDayCount + recentActiveDays.length)
  return { activeDayCount, archivedActiveDayCount, recentActiveDays }
}

function mergeVoiceCueIds(
  prevIds: readonly string[],
  prevCumulative: number,
  observedIds: Iterable<string>,
): { readonly seenVoiceCueIds: readonly string[]; readonly voiceCueCumulative: number } {
  const seen = new Set<string>(prevIds)
  const list = [...prevIds]
  let cumulative = Math.max(prevCumulative, prevIds.length)
  for (const id of observedIds) {
    const trimmed = id.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    list.push(trimmed)
    cumulative += 1
  }
  const bounded = list.length > MAX_SEEN_VOICE_CUE_IDS ? list.slice(-MAX_SEEN_VOICE_CUE_IDS) : list
  return { seenVoiceCueIds: bounded, voiceCueCumulative: cumulative }
}

function mergeCumulativeMonotonic(
  base: RelationshipCumulativeRecord,
  incoming: RelationshipCumulativeRecord,
  now: number,
): RelationshipCumulativeRecord {
  const days = mergeActiveDays(base, incoming.recentActiveDays)
  const voice = mergeVoiceCueIds(base.seenVoiceCueIds, base.voiceCueCumulative, incoming.seenVoiceCueIds)
  const activeDayCount = Math.max(days.activeDayCount, incoming.activeDayCount)
  const voiceCueCumulative = Math.max(voice.voiceCueCumulative, incoming.voiceCueCumulative)
  const voiceCueCount = Math.max(base.voiceCueCount, incoming.voiceCueCount, voiceCueCumulative)
  return {
    activeDayCount,
    archivedActiveDayCount: Math.max(days.archivedActiveDayCount, incoming.archivedActiveDayCount),
    recentActiveDays: days.recentActiveDays,
    desktopChatTurns: Math.max(base.desktopChatTurns, incoming.desktopChatTurns),
    qqOwnerInCount: Math.max(base.qqOwnerInCount, incoming.qqOwnerInCount),
    lastQqMessageId: Math.max(base.lastQqMessageId, incoming.lastQqMessageId),
    voiceCueCount,
    voiceCueCumulative,
    seenVoiceCueIds: voice.seenVoiceCueIds,
    updatedAt: Math.max(base.updatedAt, incoming.updatedAt, now),
  }
}

function cumulativeContentChanged(prev: RelationshipCumulativeRecord, next: RelationshipCumulativeRecord): boolean {
  if (
    prev.activeDayCount !== next.activeDayCount
    || prev.archivedActiveDayCount !== next.archivedActiveDayCount
    || prev.desktopChatTurns !== next.desktopChatTurns
    || prev.qqOwnerInCount !== next.qqOwnerInCount
    || prev.lastQqMessageId !== next.lastQqMessageId
    || prev.voiceCueCount !== next.voiceCueCount
    || prev.voiceCueCumulative !== next.voiceCueCumulative
    || prev.recentActiveDays.length !== next.recentActiveDays.length
    || prev.seenVoiceCueIds.length !== next.seenVoiceCueIds.length
  ) {
    return true
  }
  for (let i = 0; i < prev.recentActiveDays.length; i += 1) {
    if (prev.recentActiveDays[i] !== next.recentActiveDays[i]) return true
  }
  for (let i = 0; i < prev.seenVoiceCueIds.length; i += 1) {
    if (prev.seenVoiceCueIds[i] !== next.seenVoiceCueIds[i]) return true
  }
  return false
}

function recordLocalDay(target: Set<string>, raw: unknown): void {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    target.add(localDay(raw))
    return
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim()
    if (DATE_KEY_RE.test(trimmed)) {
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

const ACTIVE_SHARED_MEMORY_COUNT_SQL = `
SELECT COUNT(1) AS cnt
FROM memories
WHERE status = 'active'
  AND scope_kind = 'global'
  AND category != 'ai_background'
  AND CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.source.nature'), '') ELSE '' END != 'fictional'
`

function countActiveSharedMemoriesInTx(prepare: (sql: string) => StatementSync): number {
  const row = prepare(ACTIVE_SHARED_MEMORY_COUNT_SQL).get() as { cnt?: unknown } | undefined
  return nonNegInt(row?.cnt)
}

/**
 * 直接从 `avenlo-core.sqlite` 的 `memories` 表查询长期活跃共享记忆总数（`status = 'active'`、非虚构、非背景设定），
 * 无 12 条上限与 7 天时间窗限制，表缺失或库关闭时安全返回 0。
 * @param db - 核心 SQLite 只读端口或客户端。
 * @param onError - 可选异常诊断回调。
 */
export function countActiveSharedMemories(
  db: AvenloCoreDbReadOnlyPort | CompanionCoreDb,
  onError?: (error: unknown) => void,
): number {
  if ('isClosed' in db && typeof db.isClosed === 'function' && db.isClosed()) return 0
  try {
    return db.withRead((_db, prepare) => {
      const tables = inspectCoreTables(prepare, ['memories'])
      if (!tables.has('memories')) return 0
      return countActiveSharedMemoriesInTx(prepare)
    }, 0)
  } catch (error: unknown) {
    onError?.(error)
    return 0
  }
}

function readCumulativeRecordInTx(prepare: (sql: string) => StatementSync): RelationshipCumulativeRecord {
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(RELATIONSHIP_CUMULATIVE_KV_KEY) as {
    value_json?: unknown
  } | undefined
  return parseCumulativeRecord(row?.value_json)
}

function writeCumulativeRecordInTx(
  prepare: (sql: string) => StatementSync,
  record: RelationshipCumulativeRecord,
  now: number,
): void {
  prepare(
    'INSERT INTO companion_kv (key, value_json, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
  ).run(RELATIONSHIP_CUMULATIVE_KV_KEY, JSON.stringify(record), now)
}

/**
 * 在 `companion_kv` 原子递增一次真实电脑端聊天轮次并合并当日活跃日期（严格单调不倒扣）。
 * @param db - 核心 SQLite 数据库客户端。
 * @param now - 当前毫秒时间戳。
 * @param onError - 可选异常诊断回调。
 * @returns 写入成功时返回 `true`，库关闭或写入失败时返回 `false`。
 */
export function recordDesktopChatTurn(
  db: CompanionCoreDb,
  now = Date.now(),
  onError?: (error: unknown) => void,
): boolean {
  if (db.isClosed()) return false
  const safeNow = Number.isFinite(now) && now > 0 ? Math.trunc(now) : Date.now()
  const today = localDay(safeNow)
  try {
    db.withImmediateTx((_db, prepare) => {
      const prev = readCumulativeRecordInTx(prepare)
      const days = mergeActiveDays(prev, [today])
      const next: RelationshipCumulativeRecord = {
        ...prev,
        activeDayCount: days.activeDayCount,
        archivedActiveDayCount: days.archivedActiveDayCount,
        recentActiveDays: days.recentActiveDays,
        desktopChatTurns: prev.desktopChatTurns + 1,
        updatedAt: Math.max(prev.updatedAt, safeNow),
      }
      writeCumulativeRecordInTx(prepare, next, safeNow)
    })
    return true
  } catch (error: unknown) {
    onError?.(error)
    return false
  }
}

/**
 * 从 `CompanionCoreDb` 汇总跨面关系成长指标并单调刷新 `companion_kv` 高水位；
 * 任何缺表、只读限制、关闭或损坏行均安全降级而不倒扣已累计分值。
 * @param db - 核心 SQLite 数据库客户端。
 * @param onError - 可选异常诊断回调。
 */
export function readCrossSurfaceRelationshipMetrics(
  db: CompanionCoreDb,
  onError?: (error: unknown) => void,
): CrossSurfaceRelationshipMetrics {
  if (db.isClosed()) return ZERO_METRICS
  try {
    const sampled = db.withRead((_db, prepare) => {
      const tables = inspectCoreTables(prepare, RELATIONSHIP_CORE_TABLES)
      if (tables.size === 0) {
        return { metrics: ZERO_METRICS, nextRecord: undefined as RelationshipCumulativeRecord | undefined, canPersist: false }
      }

      const hasKv = tables.has('companion_kv')
      const prev = hasKv ? readCumulativeRecordInTx(prepare) : EMPTY_CUMULATIVE_RECORD
      const observedDays = new Set<string>()
      let sharedMemoryCount = 0
      let nextQqOwnerInCount = prev.qqOwnerInCount
      let nextLastQqMessageId = prev.lastQqMessageId
      let voiceMemoryCount = 0
      const observedVoiceCueIds: string[] = []

      if (hasVerifiedQqOwner(prepare, tables)) {
        const statsRow = prepare(
          "SELECT COUNT(1) AS cnt, COALESCE(MAX(rowid), 0) AS max_id FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in'",
        ).get() as { cnt?: unknown; max_id?: unknown } | undefined
        const currentCount = nonNegInt(statsRow?.cnt)
        const maxId = nonNegInt(statsRow?.max_id)
        if (prev.lastQqMessageId <= 0) {
          nextQqOwnerInCount = Math.max(prev.qqOwnerInCount, currentCount)
          nextLastQqMessageId = Math.max(prev.lastQqMessageId, maxId)
        } else if (maxId > prev.lastQqMessageId) {
          const deltaRow = prepare(
            "SELECT COUNT(1) AS cnt FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in' AND rowid > ?",
          ).get(prev.lastQqMessageId) as { cnt?: unknown } | undefined
          const newCount = nonNegInt(deltaRow?.cnt)
          nextQqOwnerInCount = Math.max(prev.qqOwnerInCount + newCount, currentCount)
          nextLastQqMessageId = maxId
        } else {
          nextQqOwnerInCount = Math.max(prev.qqOwnerInCount, currentCount)
        }

        const dayRows = prepare(
          "SELECT created_at FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in' ORDER BY created_at DESC LIMIT ?",
        ).all(DAY_SCAN_LIMIT)
        for (const row of dayRows) {
          if (isRecord(row)) recordLocalDay(observedDays, row['created_at'])
        }
      }

      if (tables.has('companion_rhythm_days')) {
        const rhythmRows = prepare('SELECT day FROM companion_rhythm_days ORDER BY day DESC LIMIT ?').all(DAY_SCAN_LIMIT)
        for (const row of rhythmRows) {
          if (isRecord(row)) recordLocalDay(observedDays, row['day'])
        }
      }

      if (tables.has('memories')) {
        sharedMemoryCount = countActiveSharedMemoriesInTx(prepare)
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
            recordLocalDay(observedDays, payload['createdAt'] ?? row['updated_at'])
            if (isVoiceMemoryPayload(payload)) voiceMemoryCount += 1
          } else {
            recordLocalDay(observedDays, row['updated_at'])
          }
        }
      }

      if (tables.has('memory_cues')) {
        const cueRows = prepare(
          "SELECT id, created_at FROM memory_cues WHERE session_id LIKE 'avenlo-pet:voice:%' AND session_id NOT LIKE 'avenlo-pet:voice:avenlo-skydive-%' ORDER BY rowid ASC LIMIT ?",
        ).all(DAY_SCAN_LIMIT)
        for (const row of cueRows) {
          if (!isRecord(row)) continue
          recordLocalDay(observedDays, row['created_at'])
          if (typeof row['id'] === 'string' && row['id'].trim().length > 0) {
            observedVoiceCueIds.push(row['id'])
          }
        }
      }

      const days = mergeActiveDays(prev, observedDays)
      const voice = mergeVoiceCueIds(prev.seenVoiceCueIds, prev.voiceCueCumulative, observedVoiceCueIds)
      // 取 `memory_cues` 累计去重数与 `memories` 语音记忆数的高水位，杜绝同一语音对话在两张表各计一遍。
      const nextVoiceCueCount = Math.max(prev.voiceCueCount, voice.voiceCueCumulative, voiceMemoryCount)
      const nowMs = Date.now()
      const nextRecord: RelationshipCumulativeRecord = {
        activeDayCount: days.activeDayCount,
        archivedActiveDayCount: days.archivedActiveDayCount,
        recentActiveDays: days.recentActiveDays,
        desktopChatTurns: prev.desktopChatTurns,
        qqOwnerInCount: nextQqOwnerInCount,
        lastQqMessageId: nextLastQqMessageId,
        voiceCueCount: nextVoiceCueCount,
        voiceCueCumulative: voice.voiceCueCumulative,
        seenVoiceCueIds: voice.seenVoiceCueIds,
        updatedAt: Math.max(prev.updatedAt, nowMs),
      }
      const changed = cumulativeContentChanged(prev, nextRecord)

      return {
        metrics: {
          activeInteractionDays: nextRecord.activeDayCount,
          desktopChatTurns: nextRecord.desktopChatTurns,
          qqInteractionCount: nextRecord.qqOwnerInCount,
          voiceInteractionCount: nextRecord.voiceCueCount,
          sharedMemoryCount,
        },
        nextRecord: changed ? nextRecord : undefined,
        canPersist: hasKv && changed,
      }
    }, { metrics: ZERO_METRICS, nextRecord: undefined, canPersist: false })

    if (sampled.canPersist && sampled.nextRecord !== undefined && !db.isClosed()) {
      const candidate = sampled.nextRecord
      try {
        db.withImmediateTx((_db, prepare) => {
          const latest = readCumulativeRecordInTx(prepare)
          const merged = mergeCumulativeMonotonic(latest, candidate, Date.now())
          if (cumulativeContentChanged(latest, merged)) {
            writeCumulativeRecordInTx(prepare, merged, merged.updatedAt)
          }
        })
      } catch (persistError: unknown) {
        onError?.(persistError)
      }
    }

    return sampled.metrics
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
      const freshStamp = db.isClosed() ? '' : db.getChangeStamp()
      cached = { stamp: freshStamp, fetchedAt: safeNow, value }
      return value
    },
    invalidate(): void {
      cached = undefined
    },
  }
}
