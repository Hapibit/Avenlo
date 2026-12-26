/**
 * Zep / Graphiti + MIRIX 双时态有效性与 SQLite 4.0 情景时间线引擎。
 * 严格区分真实事件生效时间（occurredFrom..occurredTo / validFrom..validTo）
 * 与系统记录/取代时间（createdAt..supersededAt），并通过 FTS5 中英双语分词 + 常驻 WAL 连接池加速检索。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  closeAllCoreDbs,
  closeCoreDb,
  getCoreDbPoolStats,
  openCoreDb,
  resolveCoreDbPath,
  type AvenloCoreDbService,
} from './core-db.ts'
import { refuseSecrets } from './evolution.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import type { MemoryId, MemoryRecord } from './types.ts'

/** 释放指定目录或数据库路径对应的核心 SQLite 连接句柄。 */
export function closeEpisodicTimelineDb(dirOrDbPath?: string): void { closeCoreDb(dirOrDbPath) }
/** 清空并关闭全部核心 SQLite 连接池句柄。 */
export function closeAllEpisodicTimelineDbs(): void { closeAllCoreDbs() }
/** 返回当前核心 SQLite 连接池统计信息。 */
export function getEpisodicDbPoolStats(): { readonly openHandles: number } {
  return { openHandles: getCoreDbPoolStats().openHandles }
}

const SYMBOL_ALIAS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z0-9_])c\+\+(?![a-z0-9_+])/giu, 'c__plus__plus'],
  [/(?<![a-z0-9_])c#(?![a-z0-9_#])/giu, 'c__sharp'],
  [/(?<![a-z0-9_])f#(?![a-z0-9_#])/giu, 'f__sharp'],
  [/(?<![a-z0-9_])\.net(?![a-z0-9_])/giu, 'dotnet'],
]
const UNINDEXED_SEGMENT_RE = /(?:[+#/:=*]|^[a-z]$)/iu

/** 中英文双语 2-gram + 词元 + 符号词特征分词，供 FTS5 索引与检索对齐。 */
export function tokenizeForEpisodicFts(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase()
  const terms = new Set<string>()
  for (const [pattern, alias] of SYMBOL_ALIAS_PATTERNS) {
    if (pattern.test(norm)) terms.add(alias)
    pattern.lastIndex = 0
  }
  for (const word of norm.match(/[a-z0-9._@-]{2,}/gu) ?? []) terms.add(word)
  for (const span of norm.match(/[\p{Script=Han}]+/gu) ?? []) {
    if (span.length === 1) { terms.add(span); continue }
    if (span.length <= 4) terms.add(span)
    for (let i = 0; i <= span.length - 2; i += 1) terms.add(span.slice(i, i + 2))
  }
  return [...terms].slice(0, 128)
}

/** 检测查询中是否包含未稳定入 FTS5 词元的非空白词段（如 `C++`/`C#`/单字符符号），需走精确 `LIKE` 校验。 */
export function hasUnindexedEpisodicTerms(rawQuery: string): boolean {
  const norm = rawQuery.normalize('NFKC').trim()
  if (norm.length === 0) return false
  return norm.split(/\s+/u).some(seg => seg.length > 0 && UNINDEXED_SEGMENT_RE.test(seg))
}

/** 将一条情景记录的摘要、标签和场景拼成 FTS5 索引词元文本。 */
export function buildEpisodicFtsDocument(summary: string, tagsOrJson: readonly string[] | string, scene: string): string {
  const tagsText = typeof tagsOrJson === 'string' ? tagsOrJson : tagsOrJson.join(' ')
  return tokenizeForEpisodicFts(`${summary} ${tagsText} ${scene}`).join(' ')
}

/** 构造安全的 FTS5 `MATCH` 表达式（逐词双引号转义，永不因特殊字符报错）。 */
export function buildSafeFtsMatchQuery(queryText: string): string | undefined {
  const terms = tokenizeForEpisodicFts(queryText).slice(0, 12)
  return terms.length === 0 ? undefined : terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' AND ')
}

/** 转义 SQL `LIKE` 通配符 `%`、`_`、`\`（配合 `ESCAPE '\'`）。 */
export function escapeSqlLikePattern(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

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
    console.warn('[avenlo-memory] episodic JSON array parse fallback:', error instanceof Error ? error.message : error)
    return []
  }
}

const VALID_EPISODE_KINDS = new Set<string>(['turn', 'cue', 'memory_write', 'supersession', 'forget', 'prospective'])

function parseEpisodeKind(raw: unknown): EpisodicEventKind {
  return typeof raw === 'string' && VALID_EPISODE_KINDS.has(raw) ? (raw as EpisodicEventKind) : 'turn'
}

/** 持久化在 `avenlo-core.sqlite` 的长期情景时间线存储（Plan/只读空库零落盘，常驻 WAL + FTS5）。 */
export class EpisodicTimelineStore {
  readonly dbPath: string
  readonly maxEpisodes: number
  private readonly coreDb: AvenloCoreDbService
  private writesSincePrune = 0

  constructor(dirOrDbPath: string, options: { readonly maxEpisodes?: number; readonly coreDb?: AvenloCoreDbService } = {}) {
    this.dbPath = resolveCoreDbPath(dirOrDbPath)
    this.coreDb = options.coreDb ?? openCoreDb(this.dbPath)
    this.maxEpisodes = Math.max(50, options.maxEpisodes ?? DEFAULT_MAX_EPISODES)
  }

  /** 在外部 `BEGIN IMMEDIATE` 事务中同步追加一条情景事件（供原子提交路径复用）。 */
  appendEpisodeInTx(
    _db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    input: EpisodicEventInput,
  ): EpisodicEventRecord | undefined {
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

    const dupRow = prepare(
      'SELECT id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, tags_json, memory_ids_json, scene, created_at FROM episodic_events WHERE summary_hash = ? AND occurred_ms >= ? ORDER BY occurred_ms DESC LIMIT 1',
    ).get(summaryHash, occurredMs - 60_000) as Record<string, unknown> | undefined
    if (dupRow !== undefined) return this.mapRow(dupRow)

    const id = `ep_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    prepare(`
      INSERT INTO episodic_events (id, occurred_at, occurred_ms, session_id, workspace_id, kind, summary, summary_hash, tags_json, memory_ids_json, scene, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, occurredAt, occurredMs, sessionId, workspaceId, input.kind, summary, summaryHash, tagsJson, memoryIdsJson, scene, nowIso)
    prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)').run(id, ftsContent)

    this.writesSincePrune += 1
    if (this.writesSincePrune >= AUTO_PRUNE_WRITE_INTERVAL) {
      this.writesSincePrune = 0
      this.pruneExcessRowsWithStmt(prepare, this.maxEpisodes)
    }
    return { id, occurredAt, occurredMs, sessionId, workspaceId, kind: input.kind, summary, tags, memoryIds, scene, createdAt: nowIso }
  }

  /** 追加一条情景事件；若含高危凭据或正文为空则返回 undefined，绝不落盘泄密。 */
  appendEpisode(input: EpisodicEventInput): EpisodicEventRecord | undefined {
    const summary = input.summary.trim().slice(0, 600)
    if (summary.length === 0 || containsHighRiskSecret(summary)) return undefined
    try {
      return this.coreDb.withImmediateTx((db, prepare) => this.appendEpisodeInTx(db, prepare, input))
    } catch (error: unknown) {
      reportMemoryUnexpectedFallback('episodic appendEpisode', error)
      return undefined
    }
  }

  /** 按时间范围、工作区、会话或关键词（FTS5 索引优先，特殊符号回退安全 LIKE ESCAPE）查询长期情景时间线。 */
  queryEpisodes(options: EpisodicQueryOptions = {}): EpisodicEventRecord[] {
    return this.coreDb.withRead<EpisodicEventRecord[]>((_db, prepare) => {
      if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodic_events'").get() === undefined) return []
      const clauses: string[] = []
      const params: Array<string | number> = []
      const sinceMs = parseIsoMs(options.since)
      const untilMs = parseIsoMs(options.until)
      if (sinceMs !== undefined) { clauses.push('e.occurred_ms >= ?'); params.push(sinceMs) }
      if (untilMs !== undefined) { clauses.push('e.occurred_ms <= ?'); params.push(untilMs) }
      if (options.workspaceId !== undefined && options.workspaceId.trim().length > 0) {
        clauses.push('e.workspace_id = ?'); params.push(options.workspaceId.trim())
      }
      if (options.sessionId !== undefined && options.sessionId.trim().length > 0) {
        clauses.push('e.session_id = ?'); params.push(options.sessionId.trim())
      }
      if (options.kind !== undefined) { clauses.push('e.kind = ?'); params.push(options.kind) }

      const limit = Math.max(1, Math.min(500, options.limit ?? 50))
      const rawQuery = options.query?.trim() ?? ''
      if (rawQuery.length > 0) {
        const requireExactLikeCheck = hasUnindexedEpisodicTerms(rawQuery)
        const ftsMatch = requireExactLikeCheck ? undefined : buildSafeFtsMatchQuery(rawQuery)
        if (ftsMatch !== undefined) {
          const whereFts = `WHERE ${[...clauses, 'f.content MATCH ?'].join(' AND ')}`
          try {
            const ftsRows = prepare(`
              SELECT e.id, e.occurred_at, e.occurred_ms, e.session_id, e.workspace_id, e.kind, e.summary, e.tags_json, e.memory_ids_json, e.scene, e.created_at
              FROM episodic_events e
              JOIN episodic_events_fts f ON f.event_id = e.id
              ${whereFts}
              ORDER BY e.occurred_ms DESC, e.rowid DESC
              LIMIT ?
            `).all(...params, ftsMatch, limit) as Array<Record<string, unknown>>
            if (ftsRows.length > 0) return ftsRows.map(row => this.mapRow(row))
          } catch (ftsErr: unknown) {
            console.warn('[avenlo-memory] episodic FTS query fallback to LIKE:', ftsErr instanceof Error ? ftsErr.message : ftsErr)
          }
        }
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
    }, [])
  }

  /** 在外部 `BEGIN IMMEDIATE` 事务内同步清理引用指定记忆 ID 的历史情景事件及其 FTS5 索引。 */
  purgeByMemoryIdsInTx(
    _db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    ids: readonly string[],
  ): number {
    const targetIds = new Set(ids.map(id => id.trim()).filter(id => id.length > 0))
    if (targetIds.size === 0) return 0
    const toDelete = new Set<string>()
    if (targetIds.size <= 16) {
      const findByMemId = prepare(
        "SELECT id, memory_ids_json FROM episodic_events WHERE memory_ids_json != '[]' AND memory_ids_json != '' AND instr(memory_ids_json, ?) > 0",
      )
      for (const memId of targetIds) {
        const rows = findByMemId.all(JSON.stringify(memId)) as Array<Record<string, unknown>>
        for (const row of rows) {
          const eventId = typeof row.id === 'string' ? row.id : ''
          if (eventId.length === 0 || toDelete.has(eventId)) continue
          const linked = parseJsonStringArray(row.memory_ids_json)
          if (linked.some(linkedId => targetIds.has(linkedId))) toDelete.add(eventId)
        }
      }
    } else {
      const rows = prepare(
        "SELECT id, memory_ids_json FROM episodic_events WHERE memory_ids_json != '[]' AND memory_ids_json != ''",
      ).all() as Array<Record<string, unknown>>
      for (const row of rows) {
        const eventId = typeof row.id === 'string' ? row.id : ''
        if (eventId.length === 0) continue
        const linked = parseJsonStringArray(row.memory_ids_json)
        if (linked.some(memId => targetIds.has(memId))) toDelete.add(eventId)
      }
    }
    if (toDelete.size === 0) return 0
    let removed = 0
    const deleteFts = prepare('DELETE FROM episodic_events_fts WHERE event_id = ?')
    const deleteEvent = prepare('DELETE FROM episodic_events WHERE id = ?')
    for (const eventId of toDelete) {
      deleteFts.run(eventId)
      const res = deleteEvent.run(eventId)
      removed += Number(res.changes)
    }
    return removed
  }

  /**
   * 清理引用了指定记忆 ID 的历史情景事件及其 FTS5 索引，防止已遗忘记忆经时间线重注；库不存在时零落盘返回 0。
   * @param ids - 待清除的记忆 ID 列表。
   * @returns 实际删除的情景事件条数。
   */
  purgeByMemoryIds(ids: readonly string[]): number {
    const targetIds = new Set(ids.map(id => id.trim()).filter(id => id.length > 0))
    if (targetIds.size === 0) return 0
    return this.coreDb.withDb('write-existing', () => (
      this.coreDb.withImmediateTx((txDb, txPrepare) => this.purgeByMemoryIdsInTx(txDb, txPrepare, [...targetIds]))
    )) ?? 0
  }

  /** 清理过期或超出上限的历史情景记录并同步清理 FTS5 索引；库不存在时零落盘返回 0。 */
  pruneOldEpisodes(options: { readonly before?: string; readonly maxRows?: number } = {}): number {
    return this.coreDb.withDb('write-existing', () => (
      this.coreDb.withImmediateTx((_db, prepare) => {
        let removed = 0
        const beforeMs = parseIsoMs(options.before)
        if (beforeMs !== undefined) {
          prepare('DELETE FROM episodic_events_fts WHERE event_id IN (SELECT id FROM episodic_events WHERE occurred_ms < ?)').run(beforeMs)
          const res = prepare('DELETE FROM episodic_events WHERE occurred_ms < ?').run(beforeMs)
          removed += Number(res.changes)
        }
        if (options.maxRows !== undefined && options.maxRows >= 0) {
          removed += this.pruneExcessRowsWithStmt(prepare, Math.floor(options.maxRows))
        }
        return removed
      })
    )) ?? 0
  }

  /** 统计当前已记录的情景事件数；库不存在时返回 0。 */
  countEpisodes(): number {
    return this.coreDb.withRead<number>((_db, prepare) => {
      if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodic_events'").get() === undefined) return 0
      const row = prepare('SELECT COUNT(*) AS cnt FROM episodic_events').get() as Record<string, unknown> | undefined
      return typeof row?.cnt === 'number' ? row.cnt : Number(row?.cnt ?? 0)
    }, 0)
  }

  /** 单事务幂等修复滞后或缺失的 FTS5 情景索引并将 `episodic_meta.fts_version` 推进至 `'4'`。 */
  repairFtsIndex(): { readonly ftsVer: string; readonly evCnt: number; readonly ftsCnt: number } {
    return this.coreDb.withImmediateTx((_db, prepare) => {
      const currentVer = (prepare("SELECT value FROM episodic_meta WHERE key = 'fts_version'").get() as { value?: string } | undefined)?.value
      const evCnt = (prepare('SELECT COUNT(*) AS c FROM episodic_events').get() as { c?: number } | undefined)?.c ?? 0
      const ftsCnt = (prepare('SELECT COUNT(*) AS c FROM episodic_events_fts').get() as { c?: number } | undefined)?.c ?? 0
      if (currentVer !== '4' || ftsCnt !== evCnt) {
        prepare('DELETE FROM episodic_events_fts').run()
        const rows = prepare('SELECT id, summary, tags_json, scene FROM episodic_events').all() as Array<Record<string, unknown>>
        const ins = prepare('INSERT INTO episodic_events_fts (event_id, content) VALUES (?, ?)')
        for (const row of rows) {
          const id = typeof row.id === 'string' ? row.id : ''
          if (id.length === 0) continue
          ins.run(id, buildEpisodicFtsDocument(
            typeof row.summary === 'string' ? row.summary : '',
            parseJsonStringArray(row.tags_json),
            typeof row.scene === 'string' ? row.scene : '',
          ))
        }
        prepare("INSERT OR REPLACE INTO episodic_meta (key, value) VALUES ('fts_version', '4')").run()
      }
      return {
        ftsVer: '4',
        evCnt,
        ftsCnt: (prepare('SELECT COUNT(*) AS c FROM episodic_events_fts').get() as { c?: number } | undefined)?.c ?? 0,
      }
    })
  }

  close(): void { closeCoreDb(this.dbPath) }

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
