/**
 * Zep / Graphiti + MIRIX 双时态有效性与 SQLite 4.0 情景时间线引擎。
 * 严格区分真实事件生效时间（occurredFrom..occurredTo / validFrom..validTo）
 * 与系统记录/取代时间（createdAt..supersededAt），并通过 FTS5 中英双语分词 + 常驻 WAL 连接池加速检索。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  buildEpisodicFtsDocument,
  buildSafeFtsMatchQuery,
  closeEpisodicTimelineDb,
  escapeSqlLikePattern,
  hasUnindexedEpisodicTerms,
  resolveEpisodicDbPath,
  withEpisodicDb,
} from './episodic-db.ts'
import { refuseSecrets } from './evolution.ts'
import type { MemoryId, MemoryRecord } from './types.ts'

export { closeAllEpisodicTimelineDbs, closeEpisodicTimelineDb, getEpisodicDbPoolStats } from './episodic-db.ts'

const DEFAULT_MAX_EPISODES = 2500
const AUTO_PRUNE_WRITE_INTERVAL = 100

/** 双时态时间旅行查询条件。 */
export interface BiTemporalQuery {
  /** 现实世界事件发生时刻（验证事件本身在该时间点是否成立）。 */
  readonly eventAt?: string
  /** 系统认知截点（验证系统在该历史时刻是否已写入且尚未被取代）。 */
  readonly asOf?: string
}

/** 情景时间线事件类别。 */
export type EpisodicEventKind = 'turn' | 'cue' | 'memory_write' | 'supersession' | 'forget' | 'prospective'

/** 追加情景事件时的输入结构。 */
export interface EpisodicEventInput {
  readonly occurredAt?: string
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly kind: EpisodicEventKind
  readonly summary: string
  readonly tags?: readonly string[]
  readonly memoryIds?: readonly MemoryId[]
  readonly scene?: string
}

/** 已持久化的情景时间线事件记录。 */
export interface EpisodicEventRecord {
  readonly id: string
  readonly occurredAt: string
  readonly occurredMs: number
  readonly sessionId: string
  readonly workspaceId: string
  readonly kind: EpisodicEventKind
  readonly summary: string
  readonly tags: readonly string[]
  readonly memoryIds: readonly MemoryId[]
  readonly scene: string
  readonly createdAt: string
}

/** 情景时间线检索参数。 */
export interface EpisodicQueryOptions {
  readonly since?: string
  readonly until?: string
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly kind?: EpisodicEventKind
  readonly query?: string
  readonly limit?: number
}

function parseIsoMs(value?: string): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function containsHighRiskSecret(text: string): boolean {
  try {
    refuseSecrets(text)
    return false
  } catch (error: unknown) {
    return error instanceof Error
  }
}

/**
 * 判断一条记忆在双时态（eventAt × asOf）坐标系下是否成立。
 * - eventAt 检查现实世界区间 `[occurredFrom ?? validFrom ?? createdAt, occurredTo ?? validTo ?? supersededAt)`；
 * - asOf 检查系统事务区间 `[createdAt, supersededAt ?? validTo)`，同时在未传 `eventAt` 时仍严格校验 `validFrom/validTo/occurredFrom/occurredTo/expiresAt`。
 */
export function isRecordValidBiTemporal(
  record: Pick<
    MemoryRecord,
    'status' | 'createdAt' | 'lastUsedAt' | 'expiresAt' | 'validFrom' | 'validTo' | 'occurredFrom' | 'occurredTo' | 'supersededAt'
  >,
  query: BiTemporalQuery = {},
  nowIso?: string,
): boolean {
  const hasEventAt = query.eventAt !== undefined
  const hasAsOf = query.asOf !== undefined
  const eventMs = hasEventAt ? parseIsoMs(query.eventAt) : undefined
  const asOfMs = hasAsOf ? parseIsoMs(query.asOf) : undefined
  if (hasEventAt && eventMs === undefined) return false
  if (hasAsOf && asOfMs === undefined) return false

  const ingestMs = parseIsoMs(record.createdAt) ?? 0
  let txEndMs = parseIsoMs(record.supersededAt)
  if (txEndMs === undefined && record.status !== 'active') {
    const fallbackEnd = record.status === 'deleted' || record.status === 'invalidated' ? record.lastUsedAt : undefined
    txEndMs = parseIsoMs(record.validTo) ?? parseIsoMs(fallbackEnd)
  }

  if (asOfMs !== undefined) {
    if (asOfMs < ingestMs) return false
    if (txEndMs !== undefined && asOfMs >= txEndMs) return false
  } else {
    if (record.status === 'deleted' || record.status === 'invalidated') return false
    if (!hasEventAt && record.status !== 'active') return false
  }

  const checkEventMs = eventMs ?? asOfMs ?? parseIsoMs(nowIso) ?? Date.now()
  if (hasEventAt) {
    const evStartMs = parseIsoMs(record.occurredFrom) ?? parseIsoMs(record.validFrom) ?? ingestMs
    const evEndMs = parseIsoMs(record.occurredTo)
      ?? parseIsoMs(record.validTo)
      ?? parseIsoMs(record.expiresAt)
      ?? (record.status === 'superseded' ? parseIsoMs(record.supersededAt) : undefined)
    if (checkEventMs < evStartMs) return false
    if (evEndMs !== undefined && checkEventMs >= evEndMs) return false
    return true
  }

  const validStartMs = parseIsoMs(record.validFrom) ?? parseIsoMs(record.occurredFrom)
  const validEndMs = parseIsoMs(record.validTo)
    ?? parseIsoMs(record.occurredTo)
    ?? (hasAsOf ? undefined : parseIsoMs(record.supersededAt))
  const expiresMs = parseIsoMs(record.expiresAt)
  if (validStartMs !== undefined && checkEventMs < validStartMs) return false
  if (validEndMs !== undefined && checkEventMs >= validEndMs) return false
  if (expiresMs !== undefined && checkEventMs >= expiresMs) return false
  if (!hasAsOf) {
    const supMs = parseIsoMs(record.supersededAt)
    if (supMs !== undefined && checkEventMs >= supMs) return false
  }
  return true
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch (error: unknown) {
    void error
    return []
  }
}

const VALID_EPISODE_KINDS = new Set<string>(['turn', 'cue', 'memory_write', 'supersession', 'forget', 'prospective'])

function parseEpisodeKind(raw: unknown): EpisodicEventKind {
  return typeof raw === 'string' && VALID_EPISODE_KINDS.has(raw) ? (raw as EpisodicEventKind) : 'turn'
}

/** 持久化在 `episodic.sqlite` 的长期情景时间线存储（Plan/只读空库零落盘，常驻 WAL + FTS5）。 */
export class EpisodicTimelineStore {
  readonly dbPath: string
  readonly maxEpisodes: number

  constructor(dirOrDbPath: string, options: { readonly maxEpisodes?: number } = {}) {
    this.dbPath = resolveEpisodicDbPath(dirOrDbPath)
    this.maxEpisodes = Math.max(50, options.maxEpisodes ?? DEFAULT_MAX_EPISODES)
  }

  /** 追加一条情景事件；若含高危凭据或正文为空则返回 undefined，绝不落盘泄密。 */
  appendEpisode(input: EpisodicEventInput): EpisodicEventRecord | undefined {
    const summary = input.summary.trim().slice(0, 600)
    if (summary.length === 0 || containsHighRiskSecret(summary)) return undefined
    const nowIso = new Date().toISOString()
    const occurredAt = input.occurredAt && parseIsoMs(input.occurredAt) !== undefined ? input.occurredAt : nowIso
    const occurredMs = parseIsoMs(occurredAt) ?? Date.now()
    const tags = [...new Set((input.tags ?? []).map(t => t.trim()).filter(Boolean))].slice(0, 12)
    const memoryIds = [...new Set((input.memoryIds ?? []).filter(Boolean))].slice(0, 16)
    const sessionId = input.sessionId?.trim() ?? ''
    const workspaceId = input.workspaceId?.trim() ?? ''
    const scene = input.scene?.trim() ?? ''
    const summaryHash = createHash('sha256').update(`${input.kind}|${workspaceId}|${summary.toLowerCase()}`, 'utf8').digest('hex').slice(0, 24)
    const tagsJson = JSON.stringify(tags)
    const memoryIdsJson = JSON.stringify(memoryIds)
    const ftsContent = buildEpisodicFtsDocument(summary, tags, scene)

    return withEpisodicDb<EpisodicEventRecord | undefined>(this.dbPath, 'write-create', undefined, (handle, prepare) => {
      const id = `ep_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      handle.db.exec('BEGIN IMMEDIATE')
      try {
        const dupRow = prepare(
          'SELECT id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, tags_json, memory_ids_json, scene, created_at FROM episodic_events WHERE summary_hash = ? AND occurred_ms >= ? ORDER BY occurred_ms DESC LIMIT 1',
        ).get(summaryHash, occurredMs - 60_000) as Record<string, unknown> | undefined
        if (dupRow !== undefined) {
          handle.db.exec('COMMIT')
          return this.mapRow(dupRow)
        }
        prepare(`
          INSERT INTO episodic_events (id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, summary_hash, tags_json, memory_ids_json, scene, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, occurredAt, occurredMs, sessionId, workspaceId, input.kind, summary, summaryHash, tagsJson, memoryIdsJson, scene, nowIso)
        prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)').run(id, ftsContent)

        handle.writesSincePrune += 1
        if (handle.writesSincePrune >= AUTO_PRUNE_WRITE_INTERVAL) {
          handle.writesSincePrune = 0
          this.pruneExcessRowsWithStmt(prepare, this.maxEpisodes)
        }
        handle.db.exec('COMMIT')
      } catch (err: unknown) {
        this.rollbackTransactionSafely(handle.db)
        throw err
      }

      return { id, occurredAt, occurredMs, sessionId, workspaceId, kind: input.kind, summary, tags, memoryIds, scene, createdAt: nowIso }
    })
  }

  /** 按时间范围、工作区、会话或关键词（FTS5 索引优先，特殊符号回退安全 LIKE ESCAPE）查询长期情景时间线。 */
  queryEpisodes(options: EpisodicQueryOptions = {}): EpisodicEventRecord[] {
    return withEpisodicDb<EpisodicEventRecord[]>(this.dbPath, 'readonly', [], (_handle, prepare) => {
      const clauses: string[] = []
      const params: Array<string | number> = []
      const sinceMs = parseIsoMs(options.since)
      const untilMs = parseIsoMs(options.until)
      if (sinceMs !== undefined) {
        clauses.push('e.occurred_ms >= ?'); params.push(sinceMs)
      }
      if (untilMs !== undefined) {
        clauses.push('e.occurred_ms <= ?'); params.push(untilMs)
      }
      if (options.workspaceId !== undefined && options.workspaceId.trim().length > 0) {
        clauses.push('e.workspace_id = ?'); params.push(options.workspaceId.trim())
      }
      if (options.sessionId !== undefined && options.sessionId.trim().length > 0) {
        clauses.push('e.session_id = ?'); params.push(options.sessionId.trim())
      }
      if (options.kind !== undefined) {
        clauses.push('e.kind = ?'); params.push(options.kind)
      }

      const limit = Math.max(1, Math.min(500, options.limit ?? 50))
      const rawQuery = options.query?.trim() ?? ''
      if (rawQuery.length > 0) {
        const requireExactLikeCheck = hasUnindexedEpisodicTerms(rawQuery)
        const ftsMatch = requireExactLikeCheck ? undefined : buildSafeFtsMatchQuery(rawQuery)
        if (ftsMatch !== undefined) {
          const ftsClauses = [...clauses, 'f.content MATCH ?']
          const whereFts = `WHERE ${ftsClauses.join(' AND ')}`
          try {
            const ftsRows = prepare(`
              SELECT e.id, e.occurred_at, e.occurred_ms, e.session_id, e.workspace_id, e.kind, e.summary, e.tags_json, e.memory_ids_json, e.scene, e.created_at
              FROM episodic_events e
              JOIN episodic_events_fts f ON f.event_id = e.id
              ${whereFts}
              ORDER BY e.occurred_ms DESC, e.rowid DESC
              LIMIT ?
            `).all(...params, ftsMatch, limit) as Array<Record<string, unknown>>
            if (ftsRows.length > 0) {
              return ftsRows.map(row => this.mapRow(row))
            }
          } catch (ftsErr: unknown) {
            void ftsErr
          }
        }
        // Fallback: escaped LIKE ... ESCAPE '\' (when FTS returns 0 for punctuation/substring/unindexed legacy terms)
        const likeClauses = [...clauses]
        const likeParams = [...params]
        const terms = rawQuery.toLowerCase().split(/\s+/u).filter(t => t.length > 0).slice(0, 6)
        for (const term of terms) {
          likeClauses.push("(LOWER(e.summary) LIKE ? ESCAPE '\\' OR LOWER(e.tags_json) LIKE ? ESCAPE '\\' OR LOWER(e.scene) LIKE ? ESCAPE '\\')")
          const like = `%${escapeSqlLikePattern(term)}%`
          likeParams.push(like, like, like)
        }
        const whereLike = likeClauses.length > 0 ? `WHERE ${likeClauses.join(' AND ')}` : ''
        const likeRows = prepare(`
          SELECT e.id, e.occurred_at, e.occurred_ms, e.session_id, e.workspace_id, e.kind, e.summary, e.tags_json, e.memory_ids_json, e.scene, e.created_at
          FROM episodic_events e ${whereLike}
          ORDER BY e.occurred_ms DESC, e.rowid DESC
          LIMIT ?
        `).all(...likeParams, limit) as Array<Record<string, unknown>>
        return likeRows.map(row => this.mapRow(row))
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = prepare(`
        SELECT e.id, e.occurred_at, e.occurred_ms, e.session_id, e.workspace_id, e.kind, e.summary, e.tags_json, e.memory_ids_json, e.scene, e.created_at
        FROM episodic_events e ${whereSql}
        ORDER BY e.occurred_ms DESC, e.rowid DESC
        LIMIT ?
      `).all(...params, limit) as Array<Record<string, unknown>>
      return rows.map(row => this.mapRow(row))
    })
  }

  /**
   * 清理引用了指定记忆 ID 的历史情景事件及其 FTS5 索引，防止已遗忘记忆经时间线重注；库不存在时零落盘返回 0。
   * @param ids - 待清除的记忆 ID 列表。
   * @returns 实际删除的情景事件条数。
   */
  purgeByMemoryIds(ids: readonly string[]): number {
    const targetIds = new Set(ids.map(id => id.trim()).filter(id => id.length > 0))
    if (targetIds.size === 0) return 0
    return withEpisodicDb<number>(this.dbPath, 'write-existing', 0, (handle, prepare) => {
      const rows = prepare(
        "SELECT id, memory_ids_json FROM episodic_events WHERE memory_ids_json != '[]' AND memory_ids_json != ''",
      ).all() as Array<Record<string, unknown>>
      const toDelete: string[] = []
      for (const row of rows) {
        const eventId = typeof row.id === 'string' ? row.id : ''
        if (eventId.length === 0) continue
        const linked = parseJsonStringArray(row.memory_ids_json)
        if (linked.some(memId => targetIds.has(memId))) toDelete.push(eventId)
      }
      if (toDelete.length === 0) return 0
      let removed = 0
      handle.db.exec('BEGIN IMMEDIATE')
      try {
        const deleteFts = prepare('DELETE FROM episodic_events_fts WHERE event_id = ?')
        const deleteEvent = prepare('DELETE FROM episodic_events WHERE id = ?')
        for (const eventId of toDelete) {
          deleteFts.run(eventId)
          const res = deleteEvent.run(eventId)
          removed += Number(res.changes)
        }
        handle.db.exec('COMMIT')
      } catch (err: unknown) {
        this.rollbackTransactionSafely(handle.db)
        throw err
      }
      return removed
    })
  }

  /** 清理过期或超出上限的历史情景记录并同步清理 FTS5 索引；库不存在时零落盘返回 0。 */
  pruneOldEpisodes(options: { readonly before?: string; readonly maxRows?: number } = {}): number {
    return withEpisodicDb<number>(this.dbPath, 'write-existing', 0, (handle, prepare) => {
      let removed = 0
      handle.db.exec('BEGIN IMMEDIATE')
      try {
        const beforeMs = parseIsoMs(options.before)
        if (beforeMs !== undefined) {
          prepare('DELETE FROM episodic_events_fts WHERE event_id IN (SELECT id FROM episodic_events WHERE occurred_ms < ?)').run(beforeMs)
          const res = prepare('DELETE FROM episodic_events WHERE occurred_ms < ?').run(beforeMs)
          removed += Number(res.changes)
        }
        if (options.maxRows !== undefined && options.maxRows >= 0) {
          removed += this.pruneExcessRowsWithStmt(prepare, Math.floor(options.maxRows))
        }
        handle.db.exec('COMMIT')
      } catch (err: unknown) {
        this.rollbackTransactionSafely(handle.db)
        throw err
      }
      return removed
    })
  }

  /** 统计当前已记录的情景事件数；库不存在时返回 0。 */
  countEpisodes(): number {
    return withEpisodicDb<number>(this.dbPath, 'readonly', 0, (_handle, prepare) => {
      const row = prepare('SELECT COUNT(*) AS cnt FROM episodic_events').get() as Record<string, unknown> | undefined
      return typeof row?.cnt === 'number' ? row.cnt : Number(row?.cnt ?? 0)
    })
  }

  private rollbackTransactionSafely(db: DatabaseSync): void {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError: unknown) {
      if (!(rollbackError instanceof Error && /no transaction/iu.test(rollbackError.message))) {
        throw rollbackError
      }
    }
  }

  close(): void {
    closeEpisodicTimelineDb(this.dbPath)
  }

  private pruneExcessRowsWithStmt(
    prepare: (sql: string) => StatementSync,
    keep: number,
  ): number {
    const safeKeep = Math.max(0, Math.floor(keep))
    prepare(`
      DELETE FROM episodic_events_fts WHERE event_id NOT IN (
        SELECT id FROM episodic_events ORDER BY occurred_ms DESC, rowid DESC LIMIT ?
      )
    `).run(safeKeep)
    const res = prepare(`
      DELETE FROM episodic_events WHERE id NOT IN (
        SELECT id FROM episodic_events ORDER BY occurred_ms DESC, rowid DESC LIMIT ?
      )
    `).run(safeKeep)
    return Number(res.changes)
  }

  private mapRow(row: Record<string, unknown>): EpisodicEventRecord {
    return {
      id: typeof row.id === 'string' ? row.id : '',
      occurredAt: typeof row.occurred_at === 'string' ? row.occurred_at : '',
      occurredMs: typeof row.occurred_ms === 'number' ? row.occurred_ms : Number(row.occurred_ms ?? 0),
      sessionId: typeof row.session_id === 'string' ? row.session_id : '',
      workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : '',
      kind: parseEpisodeKind(row.kind),
      summary: typeof row.summary === 'string' ? row.summary : '',
      tags: parseJsonStringArray(row.tags_json),
      memoryIds: parseJsonStringArray(row.memory_ids_json) as MemoryId[],
      scene: typeof row.scene === 'string' ? row.scene : '',
      createdAt: typeof row.created_at === 'string' ? row.created_at : '',
    }
  }
}
