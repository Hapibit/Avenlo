/**
 * 基于 `avenlo-core.sqlite`（`memory_ops` 与 `memory_meta`）的版本级双时态事务账本、
 * 权威跨进程水位线、审批影响闭包哈希（防 Approval Laundering）与版本级前向因果闭包外科回滚。
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { openCoreDb, type AvenloCoreDbService } from './core-db.ts'
import { isAbortError } from './internal-helpers.ts'
import type { MemoryId, MemoryProposal, MemoryRecord, MemoryScope, MemoryTrustTier } from './types.ts'

const EXPECTED_FS_FALLBACK_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'ELOOP', 'ENAMETOOLONG',
])

/** Report unexpected non-benign fallback errors in memory storage helpers while keeping expected FS/JSON/policy rejections silent. */
export function reportMemoryUnexpectedFallback(
  scope: string,
  error: unknown,
  allowed?: 'fs' | 'json' | 'fs-or-json' | 'stream-cancel' | 'policy' | 'credential',
): void {
  if (isAbortError(error)) return
  const fsExpected = EXPECTED_FS_FALLBACK_CODES.has(
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '',
  )
  if ((allowed === 'fs' || allowed === 'fs-or-json') && fsExpected) return
  if ((allowed === 'json' || allowed === 'fs-or-json') && error instanceof SyntaxError) return
  if (allowed === 'stream-cancel' && error instanceof TypeError) return
  if (allowed === 'policy' && error instanceof Error && !(error instanceof TypeError) && !(error instanceof ReferenceError)) return
  if (allowed === 'credential' && error instanceof Error && !(error instanceof TypeError) && !(error instanceof ReferenceError)) return
  console.warn(`[avenlo-memory] ${scope}:`, error)
}

/** 不可变版本级双时态事务记录。 */
export interface MemoryOpEntry {
  readonly commitSeq: number
  readonly txId: string
  readonly at: string
  readonly op: 'CREATE' | 'SUPERSEDE' | 'MERGE' | 'MOVE' | 'FORGET' | 'COMPENSATE' | 'REVIEW' | 'EXPIRE' | 'REVERT'
  readonly scopeKey: string
  readonly sessionId?: string
  readonly recordIds: readonly MemoryId[]
  readonly replacesVersionIds: readonly MemoryId[]
  readonly derivedFromVersionIds: readonly MemoryId[]
  readonly slotKey?: string
  readonly trustTier?: MemoryTrustTier
  readonly summary: string
}

/** 极小原子跨进程水位线（<128B），支持 <0.1ms 感知他进程写入，不因派生 SQLite 删库重建漏感知。 */
export interface MemoryCommitHead {
  readonly commitSeq: number
  readonly updatedAt: string
  readonly lastTxId: string
  readonly instanceId: string
}

/** 版本级因果闭包外科回滚分析结果。 */
export interface CausalRollbackPlan {
  readonly targetTxId: string
  /** 本次应标为失效/回滚的污染版本（仅从出错版本前向追踪，绝不回溯到 factId 根误杀旧分支）。 */
  readonly directContaminatedIds: readonly MemoryId[]
  /** 同时依赖独立有效父节点的派生子项：标为 needs_reverify 而非销毁，保留良性工作。 */
  readonly multiParentNeedsReverifyIds: readonly MemoryId[]
  /** 需从双时态历史重新激活的出错前旧版本记录。 */
  readonly restoreSourceRecords: readonly MemoryRecord[]
}

/**
 * 将记忆作用域序列化为唯一字符串键。
 * @param scope - 记忆作用域对象。
 * @returns 形如 `global`、`workspace:<id>` 或 `session:<id>` 的作用域键。
 */
export function scopeKeyOf(scope: MemoryScope): string {
  if (scope.kind === 'global') return 'global'
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`
  return `session:${scope.sessionId}`
}

/**
 * 计算审批影响闭包哈希（SHA-256 前 24 位），绑定完整传递影响范围（text、scope、replaces、merge、derivedFrom、affectedIds），
 * 防止审批后被传递副作用“洗白”（Approval Laundering, 2026）。
 * @param proposal - 待审批或待提交的记忆变更提案片段。
 * @param scope - 目标写入作用域。
 * @param affectedIds - 受替换、合并或派生影响的关联记录 ID 列表。
 * @returns 24 位十六进制影响闭包哈希。
 */
export function computeEffectClosureHash(
  proposal: Pick<MemoryProposal, 'category' | 'text' | 'replaces' | 'merge' | 'derivedFrom' | 'domain' | 'kind' | 'slotKey'>,
  scope: MemoryScope,
  affectedIds: readonly string[],
): string {
  const payload = JSON.stringify({
    category: proposal.category,
    text: proposal.text,
    scope: scopeKeyOf(scope),
    domain: proposal.domain ?? null,
    kind: proposal.kind ?? null,
    slotKey: proposal.slotKey ?? null,
    replaces: proposal.replaces ?? null,
    merge: [...(proposal.merge ?? [])].sort(),
    derivedFrom: [...(proposal.derivedFrom ?? [])].sort(),
    affectedIds: [...new Set(affectedIds)].sort(),
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24)
}

/**
 * 在已有 SQLite 事务内同步读取当前提交头水位线。
 * @param prepare - 预编译 SQL 函数。
 * @returns 已记录的提交头信息；尚无提交记录时返回 `undefined`。
 */
export function readCommitHeadFromStmt(prepare: (sql: string) => StatementSync): MemoryCommitHead | undefined {
  const rows = prepare(
    "SELECT key, value FROM memory_meta WHERE key IN ('commit_seq', 'commit_updated_at', 'last_tx_id', 'instance_id')",
  ).all() as { key?: string; value?: string }[]
  if (rows.length === 0) return undefined
  const map = new Map<string, string>()
  for (const row of rows) {
    if (typeof row.key === 'string' && typeof row.value === 'string') map.set(row.key, row.value)
  }
  const rawSeq = map.get('commit_seq')
  if (rawSeq === undefined) return undefined
  const commitSeq = Number(rawSeq)
  if (!Number.isSafeInteger(commitSeq) || commitSeq < 0) return undefined
  return {
    commitSeq,
    updatedAt: map.get('commit_updated_at') ?? '',
    lastTxId: map.get('last_tx_id') ?? '',
    instanceId: map.get('instance_id') ?? '',
  }
}

/**
 * 同步读取指定核心数据库的权威提交头水位线（库缺失时零落盘返回 `undefined`）。
 * @param coreDb - 核心 SQLite 服务实例。
 * @returns 已解析的提交头信息或 `undefined`。
 */
export function readCommitHeadSync(coreDb: AvenloCoreDbService): MemoryCommitHead | undefined {
  return coreDb.withRead((_db, prepare) => readCommitHeadFromStmt(prepare), undefined)
}

/**
 * 读取权威跨进程水位线；数据库缺失或尚无提交时返回 `undefined`。
 * @param dirOrDbPath - 记忆存储目录或 `avenlo-core.sqlite` 路径。
 * @returns 解析到的提交头信息或 `undefined`。
 */
export function readCommitHead(dirOrDbPath: string): Promise<MemoryCommitHead | undefined> {
  try {
    return Promise.resolve(readCommitHeadSync(openCoreDb(dirOrDbPath)))
  } catch (error) {
    reportMemoryUnexpectedFallback('readCommitHead fallback', error, 'fs-or-json')
    return Promise.resolve(undefined)
  }
}

/**
 * 在已有 `BEGIN IMMEDIATE` 事务中原子推进 `memory_meta.commit_seq` 并追加一条 `memory_ops` 不可变日志。
 * @param _db - 当前事务所属数据库连接。
 * @param prepare - 预编译语句函数。
 * @param entry - 待追加的不可变操作日志条目。
 * @param instanceId - 执行本次提交的实例标识。
 * @returns 推进后的最新提交水位线头信息。
 */
export function appendMemoryOpInTx(
  _db: DatabaseSync,
  prepare: (sql: string) => StatementSync,
  entry: MemoryOpEntry,
  instanceId: string,
): MemoryCommitHead {
  const prevHead = readCommitHeadFromStmt(prepare)
  const monotonicSeq = Math.max(entry.commitSeq, (prevHead?.commitSeq ?? 0) + 1)
  const finalEntry: MemoryOpEntry = monotonicSeq === entry.commitSeq ? entry : { ...entry, commitSeq: monotonicSeq }
  prepare('INSERT INTO memory_ops (tx_id, commit_seq, at, payload_json) VALUES (?, ?, ?, ?)')
    .run(finalEntry.txId, finalEntry.commitSeq, finalEntry.at, JSON.stringify(finalEntry))
  const setMeta = prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)')
  setMeta.run('commit_seq', String(finalEntry.commitSeq))
  setMeta.run('commit_updated_at', finalEntry.at)
  setMeta.run('last_tx_id', finalEntry.txId)
  setMeta.run('instance_id', instanceId)
  return {
    commitSeq: finalEntry.commitSeq,
    updatedAt: finalEntry.at,
    lastTxId: finalEntry.txId,
    instanceId,
  }
}

/**
 * 原子推进跨进程水位线并追加不可变操作日志条目至 `avenlo-core.sqlite`。
 * @param dirOrDbPath - 记忆存储目录或 `avenlo-core.sqlite` 路径。
 * @param entry - 待追加的不可变操作日志条目。
 * @param instanceId - 执行本次提交的实例标识。
 * @returns 推进后的最新提交水位线头信息。
 */
export function appendMemoryOpAndHead(
  dirOrDbPath: string,
  entry: MemoryOpEntry,
  instanceId: string,
): Promise<MemoryCommitHead> {
  const coreDb = openCoreDb(dirOrDbPath)
  return Promise.resolve(coreDb.withImmediateTx((db, prepare) => appendMemoryOpInTx(db, prepare, entry, instanceId)))
}

/**
 * 读取指定 `commitSeq` 之后的增量操作记录（供跨进程对账与回溯）。
 * @param dirOrDbPath - 记忆存储目录或 `avenlo-core.sqlite` 路径。
 * @param afterCommitSeq - 起始提交序号阈值（仅返回严格大于该序号的条目）。
 * @returns 按提交顺序排列的增量操作日志数组。
 */
export function readMemoryOpsSince(dirOrDbPath: string, afterCommitSeq: number): Promise<MemoryOpEntry[]> {
  try {
    const safeAfter = Number.isFinite(afterCommitSeq) ? afterCommitSeq : 0
    const coreDb = openCoreDb(dirOrDbPath)
    return Promise.resolve(coreDb.withRead((_db, prepare) => {
      const rows = prepare(
        'SELECT payload_json FROM memory_ops WHERE commit_seq > ? ORDER BY commit_seq ASC, seq ASC',
      ).all(safeAfter) as { payload_json?: string }[]
      const out: MemoryOpEntry[] = []
      for (const row of rows) {
        if (typeof row.payload_json !== 'string') continue
        try {
          const parsed = JSON.parse(row.payload_json) as MemoryOpEntry
          if (Number.isSafeInteger(parsed.commitSeq) && parsed.commitSeq > safeAfter) out.push(parsed)
        } catch (error) {
          reportMemoryUnexpectedFallback('readMemoryOpsSince row json parse skipped', error, 'json')
        }
      }
      return out
    }, []))
  } catch (error) {
    reportMemoryUnexpectedFallback('readMemoryOpsSince fallback', error, 'fs')
    return Promise.resolve([])
  }
}

/**
 * 计算严格“版本级前向因果闭包”回滚计划：
 * 给定 Day 42 的出错事务 `targetTxId`（或目标记录 ID），仅从该版本出发沿 `replaces/historyFrom/derivedFrom`
 * 前向追踪受污染后代，绝不退回 `factId` 根误杀 Day 10 从 `R_day3` 合法派生的良性子记忆；
 * 且对同时依赖独立有效父节点的派生子项标 `needs_reverify` 而非销毁。
 * @param records - 当前记忆账本中的所有记录（含历史记录）。
 * @param targetTxIdOrRecordId - 待回滚的事务 ID 或记录 ID。
 * @returns 计算出的前向因果回滚计划；未命中目标记录或事务时返回 `undefined`。
 */
export function computeVersionCausalClosure(
  records: readonly MemoryRecord[],
  targetTxIdOrRecordId: string,
): CausalRollbackPlan | undefined {
  const byId = new Map<MemoryId, MemoryRecord>(records.map(row => [row.id, row]))
  const seedRecords = records.filter(row => row.txId === targetTxIdOrRecordId || row.id === targetTxIdOrRecordId)
  if (seedRecords.length === 0) return undefined

  const targetTxId = seedRecords[0]?.txId ?? targetTxIdOrRecordId
  const seedIds = new Set<MemoryId>(seedRecords.map(row => row.id))

  // 建立严格版本级前向邻接表：parentVersionId -> childVersionIds
  const replaceChildren = new Map<MemoryId, Set<MemoryId>>()
  const derivedChildren = new Map<MemoryId, Set<MemoryId>>()
  const link = (map: Map<MemoryId, Set<MemoryId>>, parent: MemoryId, child: MemoryId) => {
    let set = map.get(parent)
    if (set === undefined) {
      set = new Set()
      map.set(parent, set)
    }
    set.add(child)
  }

  for (const row of records) {
    if (row.replaces !== undefined) link(replaceChildren, row.replaces, row.id)
    for (const hist of row.historyFrom ?? []) link(replaceChildren, hist, row.id)
    for (const parent of row.derivedFrom ?? []) link(derivedChildren, parent, row.id)
  }

  // 1) 固定点前向迭代：合并替换/演化链（replaces/historyFrom）与单污染父派生链（derivedFrom），
  // 捕获诸如 R42 -> D1(derived) -> D2(replaces D1) 及深层多父节点全受污染（R42 -> X -> B -> M）的闭包。
  const contaminated = new Set<MemoryId>(seedIds)
  let changed = true
  while (changed) {
    changed = false
    for (const current of [...contaminated]) {
      for (const nextId of replaceChildren.get(current) ?? []) {
        if (!contaminated.has(nextId)) {
          contaminated.add(nextId)
          changed = true
        }
      }
      for (const childId of derivedChildren.get(current) ?? []) {
        if (contaminated.has(childId)) continue
        const child = byId.get(childId)
        if (child === undefined) continue
        const parents = child.derivedFrom ?? []
        const hasIndependentActiveParent = parents.some((parentId) => {
          if (contaminated.has(parentId)) return false
          const parentRow = byId.get(parentId)
          return parentRow !== undefined && parentRow.status === 'active'
        })
        if (!hasIndependentActiveParent) {
          contaminated.add(childId)
          changed = true
        }
      }
    }
  }

  // 2) 多父交汇节点及其下游（兼具污染祖先与独立有效父节点）：统一标为 `needs_reverify` 而非销毁，
  // 即使中间节点已被 superseded 也沿 replaceChildren/derivedChildren 继续向下穿透，绝不漏标当前活跃孙代。
  const multiParentNeedsReverify = new Set<MemoryId>()
  const reverifyVisited = new Set<MemoryId>(contaminated)
  const reverifyQueue: MemoryId[] = [...contaminated]
  while (reverifyQueue.length > 0) {
    const current = reverifyQueue.shift()
    if (current === undefined) break
    for (const childId of [...(derivedChildren.get(current) ?? []), ...(replaceChildren.get(current) ?? [])]) {
      if (reverifyVisited.has(childId)) continue
      const child = byId.get(childId)
      if (child === undefined) continue
      reverifyVisited.add(childId)
      if (child.status === 'active') {
        multiParentNeedsReverify.add(childId)
      }
      reverifyQueue.push(childId)
    }
  }

  // 3) 定位出错前被 `seedRecords` 取代/合并的源版本（如 R_day3），以及被污染事务连带作废（invalidatedBy 命中污染集但本身无污染父节点）的良性旧派生项（如 Day-10），
  // 按父先子后顺序恢复重建，跳过已明确 deleted 或已过期的旧版本。
  const nowMs = Date.now()
  const restoreSourceIds = new Set<MemoryId>()
  for (const seed of seedRecords) {
    if (seed.replaces !== undefined && !contaminated.has(seed.replaces)) {
      restoreSourceIds.add(seed.replaces)
    }
    for (const histId of seed.historyFrom ?? []) {
      if (!contaminated.has(histId)) restoreSourceIds.add(histId)
    }
  }
  for (const row of records) {
    if (
      row.status === 'invalidated'
      && row.invalidatedBy !== undefined
      && contaminated.has(row.invalidatedBy)
      && !contaminated.has(row.id)
      && !(row.derivedFrom ?? []).some(parentId => contaminated.has(parentId))
    ) {
      restoreSourceIds.add(row.id)
    }
  }
  const restoreCandidates = [...restoreSourceIds]
    .map(id => byId.get(id))
    .filter((row): row is MemoryRecord =>
      row !== undefined
      && row.status !== 'deleted'
      && (row.expiresAt === undefined || Date.parse(row.expiresAt) > nowMs))
  const restoreSourceRecords: MemoryRecord[] = []
  const placed = new Set<MemoryId>()
  const visitRestore = (row: MemoryRecord, stack: Set<MemoryId>) => {
    if (placed.has(row.id) || stack.has(row.id)) return
    stack.add(row.id)
    for (const parentId of row.derivedFrom ?? []) {
      if (restoreSourceIds.has(parentId)) {
        const parentRow = byId.get(parentId)
        if (parentRow !== undefined) visitRestore(parentRow, stack)
      }
    }
    stack.delete(row.id)
    placed.add(row.id)
    restoreSourceRecords.push(row)
  }
  for (const row of restoreCandidates) visitRestore(row, new Set())

  return {
    targetTxId,
    directContaminatedIds: [...contaminated],
    multiParentNeedsReverifyIds: [...multiParentNeedsReverify],
    restoreSourceRecords,
  }
}
