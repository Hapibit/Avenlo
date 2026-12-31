/**
 * 多窗口原子预算预占与退还的纯 SQLite/内存事务执行器（严格无环叶子模块，供 `budget-ledger.ts` 调用）。
 */
import type { DatabaseSync } from 'node:sqlite'

/** 单窗口预占结果镜像结构（与 `budget-ledger.ts` `BudgetReserveResult` 字段严格一致）。 */
export interface BudgetBatchWindowResult {
  readonly allowed: boolean
  readonly deduplicated: boolean
  readonly window: string
  readonly granted: number
  readonly used: number
  readonly remaining: number
  readonly backend?: 'sqlite' | 'memory'
  readonly reason?: string
}

/** 多窗口原子预占条目规格。 */
export interface BudgetBatchReserveSpec {
  readonly window: string
  readonly cost: number
  readonly defaultGrant?: number
}

/** 多窗口原子退还条目规格。 */
export interface BudgetBatchRefundSpec {
  readonly window: string
  readonly amount: number
}

/** 供 `BudgetLedger.reserveBatch` 返回的原子批量预占结果。 */
export interface BudgetBatchReserveOutcome {
  readonly allowed: boolean
  readonly deduplicated: boolean
  readonly failedIndex?: number
  readonly reason?: string
  readonly backend: 'sqlite' | 'memory'
  readonly results: readonly BudgetBatchWindowResult[]
}

/** 内存态账本内部存储句柄（供批量事务执行器读写）。 */
export interface BudgetLedgerMemoryState {
  readonly budgets: Map<string, { granted: number; used: number }>
  readonly dirtyBudgets: Set<string>
  readonly credits: Set<string>
  readonly dirtyCredits: Set<string>
  readonly batchSpecs: Map<string, ReadonlyMap<string, number>>
}

const BATCH_SPEC_PREFIX = 'reserve-batch-spec:'

function encodeBatchSpecPrefix(reserveKey: string): string {
  return `${BATCH_SPEC_PREFIX}${encodeURIComponent(reserveKey)}:`
}

function encodeBatchReserveSpec(items: readonly BudgetBatchReserveSpec[]): string {
  return [...items]
    .sort((a, b) => a.window.localeCompare(b.window))
    .map(item => `${encodeURIComponent(item.window)}=${String(item.cost)}`)
    .join('&')
}

function decodeBatchReserveSpec(encoded: string): Map<string, number> | undefined {
  if (encoded.length === 0) return undefined
  const spec = new Map<string, number>()
  for (const part of encoded.split('&')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0 || eqIdx === part.length - 1) return undefined
    let window: string
    try {
      window = decodeURIComponent(part.slice(0, eqIdx))
    } catch {
      return undefined
    }
    const rawCost = Number(part.slice(eqIdx + 1))
    if (window.length === 0 || !Number.isSafeInteger(rawCost) || rawCost <= 0 || spec.has(window)) {
      return undefined
    }
    spec.set(window, rawCost)
  }
  return spec.size > 0 ? spec : undefined
}

function readSqliteBatchSpec(db: DatabaseSync, reserveKey: string): ReadonlyMap<string, number> | undefined {
  const prefix = encodeBatchSpecPrefix(reserveKey)
  const prefixEnd = `${prefix.slice(0, -1)};`
  const row = db.prepare('SELECT id FROM am_credit WHERE id >= ? AND id < ? LIMIT 1').get(prefix, prefixEnd)
  if (typeof row?.id !== 'string' || !row.id.startsWith(prefix)) return undefined
  return decodeBatchReserveSpec(row.id.slice(prefix.length))
}

function doesBatchSpecMatch(
  recorded: ReadonlyMap<string, number> | undefined,
  incoming: readonly BudgetBatchReserveSpec[],
): boolean {
  if (recorded === undefined || recorded.size !== incoming.length) return false
  for (const item of incoming) {
    if (recorded.get(item.window) !== item.cost) return false
  }
  return true
}

function aggregateReserveSpecs(
  items: readonly BudgetBatchReserveSpec[],
): { readonly ok: true; readonly items: readonly BudgetBatchReserveSpec[] } | { readonly ok: false; readonly failedIndex: number } {
  const byWindow = new Map<string, { cost: number; defaultGrant?: number }>()
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    const window = item.window.trim()
    if (window.length === 0 || !Number.isSafeInteger(item.cost) || item.cost <= 0) {
      return { ok: false, failedIndex: i }
    }
    const existing = byWindow.get(window)
    if (existing === undefined) {
      byWindow.set(window, item.defaultGrant === undefined ? { cost: item.cost } : { cost: item.cost, defaultGrant: item.defaultGrant })
      continue
    }
    const nextCost = existing.cost + item.cost
    if (!Number.isSafeInteger(nextCost)) return { ok: false, failedIndex: i }
    existing.cost = nextCost
    if (existing.defaultGrant === undefined && item.defaultGrant !== undefined) {
      existing.defaultGrant = item.defaultGrant
    }
  }
  return {
    ok: true,
    items: [...byWindow.entries()].map(([window, entry]) =>
      entry.defaultGrant === undefined
        ? { window, cost: entry.cost }
        : { window, cost: entry.cost, defaultGrant: entry.defaultGrant }),
  }
}

function aggregateRefundSpecs(
  items: readonly BudgetBatchRefundSpec[],
): readonly BudgetBatchRefundSpec[] | undefined {
  const byWindow = new Map<string, number>()
  for (const item of items) {
    const window = item.window.trim()
    if (window.length === 0 || !Number.isSafeInteger(item.amount) || item.amount <= 0) return undefined
    const nextAmount = (byWindow.get(window) ?? 0) + item.amount
    if (!Number.isSafeInteger(nextAmount)) return undefined
    byWindow.set(window, nextAmount)
  }
  return [...byWindow.entries()].map(([window, amount]) => ({ window, amount }))
}

function makeBatchResult(
  window: string, allowed: boolean, deduplicated: boolean, granted: number, used: number,
  backend: 'sqlite' | 'memory', reason?: string,
): BudgetBatchWindowResult {
  return {
    allowed, deduplicated, window, granted, used, remaining: Math.max(0, granted - used), backend,
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * 在纯内存账本状态下原子校验并扣减多窗口预算（先聚合重复窗口，再校验幂等规格一致性）。
 * @param mem - 内存态账本内部存储句柄。
 * @param items - 待同时预占的窗口规格列表。
 * @param creditKey - 可选幂等消费键。
 * @returns 原子批量预占结果。
 */
export function runMemoryBatchReserve(
  mem: BudgetLedgerMemoryState,
  items: readonly BudgetBatchReserveSpec[],
  creditKey: string | undefined,
): BudgetBatchReserveOutcome {
  const agg = aggregateReserveSpecs(items)
  if (!agg.ok) {
    return {
      allowed: false, deduplicated: false, failedIndex: agg.failedIndex, reason: 'invalid-cost', backend: 'memory',
      results: items.map(item => makeBatchResult(item.window, false, false, 0, 0, 'memory', 'invalid-cost')),
    }
  }
  const aggregated = agg.items
  for (const item of aggregated) {
    if (item.defaultGrant !== undefined && !mem.budgets.has(item.window)) {
      mem.budgets.set(item.window, { granted: item.defaultGrant, used: 0 })
      mem.dirtyBudgets.add(item.window)
    }
  }
  const entries = aggregated.map(item => mem.budgets.get(item.window) ?? { granted: 0, used: 0 })
  if (creditKey !== undefined && mem.credits.has(creditKey)) {
    const matched = doesBatchSpecMatch(mem.batchSpecs.get(creditKey), aggregated)
    if (!matched) {
      return {
        allowed: false, deduplicated: false, failedIndex: 0, reason: 'credit-key-spec-mismatch', backend: 'memory',
        results: aggregated.map((item, i) => {
          const e = entries[i] ?? { granted: 0, used: 0 }
          return makeBatchResult(item.window, false, false, e.granted, e.used, 'memory', 'credit-key-spec-mismatch')
        }),
      }
    }
    return {
      allowed: true, deduplicated: true, backend: 'memory',
      results: aggregated.map((item, i) => {
        const e = entries[i] ?? { granted: 0, used: 0 }
        return makeBatchResult(item.window, true, true, e.granted, e.used, 'memory')
      }),
    }
  }
  const failedIdx = aggregated.findIndex((item, i) => {
    const e = entries[i] ?? { granted: 0, used: 0 }
    return e.granted - e.used < item.cost
  })
  if (failedIdx >= 0) {
    return {
      allowed: false, deduplicated: false, failedIndex: failedIdx, backend: 'memory',
      results: aggregated.map((item, i) => {
        const e = entries[i] ?? { granted: 0, used: 0 }
        return makeBatchResult(item.window, false, false, e.granted, e.used, 'memory')
      }),
    }
  }
  const results = aggregated.map((item, i) => {
    const e = entries[i] ?? { granted: 0, used: 0 }
    const nextUsed = e.used + item.cost
    mem.budgets.set(item.window, { granted: e.granted, used: nextUsed })
    mem.dirtyBudgets.add(item.window)
    return makeBatchResult(item.window, true, false, e.granted, nextUsed, 'memory')
  })
  if (creditKey !== undefined) {
    mem.credits.add(creditKey)
    mem.dirtyCredits.add(creditKey)
    mem.batchSpecs.set(creditKey, new Map(aggregated.map(item => [item.window, item.cost])))
  }
  return { allowed: true, deduplicated: false, backend: 'memory', results }
}

/**
 * 在单次 SQLite `BEGIN IMMEDIATE` 事务内原子校验并扣减多窗口预算（先聚合重复窗口，再校验幂等规格一致性）。
 * @param db - 已进入写事务的 `DatabaseSync` 实例。
 * @param items - 待同时预占的窗口规格列表。
 * @param creditKey - 可选幂等消费键。
 * @returns 原子批量预占结果。
 */
export function runSqliteBatchReserve(
  db: DatabaseSync,
  items: readonly BudgetBatchReserveSpec[],
  creditKey: string | undefined,
): BudgetBatchReserveOutcome {
  const agg = aggregateReserveSpecs(items)
  if (!agg.ok) {
    return {
      allowed: false, deduplicated: false, failedIndex: agg.failedIndex, reason: 'invalid-cost', backend: 'sqlite',
      results: items.map(item => makeBatchResult(item.window, false, false, 0, 0, 'sqlite', 'invalid-cost')),
    }
  }
  const aggregated = agg.items
  for (const item of aggregated) {
    if (item.defaultGrant !== undefined) {
      db.prepare('INSERT OR IGNORE INTO am_budget (window, granted, used) VALUES (?, ?, 0)').run(item.window, item.defaultGrant)
    }
  }
  const entries = aggregated.map((item) => {
    const row = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(item.window)
    return {
      granted: typeof row?.granted === 'number' ? row.granted : 0,
      used: typeof row?.used === 'number' ? row.used : 0,
    }
  })
  if (creditKey !== undefined && db.prepare('SELECT id FROM am_credit WHERE id = ?').get(creditKey) !== undefined) {
    const matched = doesBatchSpecMatch(readSqliteBatchSpec(db, creditKey), aggregated)
    if (!matched) {
      return {
        allowed: false, deduplicated: false, failedIndex: 0, reason: 'credit-key-spec-mismatch', backend: 'sqlite',
        results: aggregated.map((item, i) => {
          const e = entries[i] ?? { granted: 0, used: 0 }
          return makeBatchResult(item.window, false, false, e.granted, e.used, 'sqlite', 'credit-key-spec-mismatch')
        }),
      }
    }
    return {
      allowed: true, deduplicated: true, backend: 'sqlite',
      results: aggregated.map((item, i) => {
        const e = entries[i] ?? { granted: 0, used: 0 }
        return makeBatchResult(item.window, true, true, e.granted, e.used, 'sqlite')
      }),
    }
  }
  const failedIdx = aggregated.findIndex((item, i) => {
    const e = entries[i] ?? { granted: 0, used: 0 }
    return e.granted - e.used < item.cost
  })
  if (failedIdx >= 0) {
    return {
      allowed: false, deduplicated: false, failedIndex: failedIdx, backend: 'sqlite',
      results: aggregated.map((item, i) => {
        const e = entries[i] ?? { granted: 0, used: 0 }
        return makeBatchResult(item.window, false, false, e.granted, e.used, 'sqlite')
      }),
    }
  }
  const results = aggregated.map((item, i) => {
    const e = entries[i] ?? { granted: 0, used: 0 }
    db.prepare('UPDATE am_budget SET used = used + ? WHERE window = ?').run(item.cost, item.window)
    return makeBatchResult(item.window, true, false, e.granted, e.used + item.cost, 'sqlite')
  })
  if (creditKey !== undefined) {
    const nowIso = new Date().toISOString()
    db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)').run(creditKey, nowIso)
    const specKey = `${encodeBatchSpecPrefix(creditKey)}${encodeBatchReserveSpec(aggregated)}`
    db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)').run(specKey, nowIso)
  }
  return { allowed: true, deduplicated: false, backend: 'sqlite', results }
}

/**
 * 在纯内存账本状态下原子退还多窗口预算（聚合重复窗口，按预占规格封顶，且仅在实际退还后记录 `refundKey`）。
 * @param mem - 内存态账本内部存储句柄。
 * @param items - 待退还的窗口与正整数额度列表。
 * @param reserveKey - 对应的预占幂等键（若提供必须已存在且存在规格记录）。
 * @param refundKey - 对应的退还幂等键（若已存在则拒绝二次退还）。
 * @returns 至少一个窗口实际完成退还时返回 `true`。
 */
export function runMemoryBatchRefund(
  mem: BudgetLedgerMemoryState,
  items: readonly BudgetBatchRefundSpec[],
  reserveKey: string | undefined,
  refundKey: string | undefined,
): boolean {
  const aggregated = aggregateRefundSpecs(items)
  if (aggregated === undefined) return false
  if (refundKey !== undefined && mem.credits.has(refundKey)) return false
  let reservedSpec: ReadonlyMap<string, number> | undefined
  if (reserveKey !== undefined) {
    if (!mem.credits.has(reserveKey)) return false
    reservedSpec = mem.batchSpecs.get(reserveKey)
    if (reservedSpec === undefined) return false
  }
  let applied = false
  for (const item of aggregated) {
    let safeAmount = item.amount
    if (reservedSpec !== undefined) {
      const reserved = reservedSpec.get(item.window)
      if (reserved === undefined || reserved <= 0) continue
      safeAmount = Math.min(item.amount, reserved)
    }
    const entry = mem.budgets.get(item.window)
    if (entry === undefined) continue
    const nextUsed = Math.max(0, entry.used - safeAmount)
    if (nextUsed < entry.used) applied = true
    mem.budgets.set(item.window, { granted: entry.granted, used: nextUsed })
    mem.dirtyBudgets.add(item.window)
  }
  if (applied && refundKey !== undefined) {
    mem.credits.add(refundKey)
    mem.dirtyCredits.add(refundKey)
  }
  return applied
}

/**
 * 在单次 SQLite `BEGIN IMMEDIATE` 事务内原子退还多窗口预算（聚合重复窗口，按预占规格封顶，且仅在实际退还后记录 `refundKey`）。
 * @param db - 已进入写事务的 `DatabaseSync` 实例。
 * @param items - 待退还的窗口与正整数额度列表。
 * @param reserveKey - 对应的预占幂等键（若提供必须已存在且存在规格记录）。
 * @param refundKey - 对应的退还幂等键（若已存在则拒绝二次退还）。
 * @returns 是否生效及更新后的各窗口余额列表。
 */
export function runSqliteBatchRefund(
  db: DatabaseSync,
  items: readonly BudgetBatchRefundSpec[],
  reserveKey: string | undefined,
  refundKey: string | undefined,
): { readonly applied: boolean; readonly updates: readonly { window: string; granted: number; used: number }[] } {
  const aggregated = aggregateRefundSpecs(items)
  if (aggregated === undefined) return { applied: false, updates: [] }
  if (refundKey !== undefined && db.prepare('SELECT id FROM am_credit WHERE id = ?').get(refundKey) !== undefined) {
    return { applied: false, updates: [] }
  }
  let reservedSpec: ReadonlyMap<string, number> | undefined
  if (reserveKey !== undefined) {
    if (db.prepare('SELECT id FROM am_credit WHERE id = ?').get(reserveKey) === undefined) {
      return { applied: false, updates: [] }
    }
    reservedSpec = readSqliteBatchSpec(db, reserveKey)
    if (reservedSpec === undefined) return { applied: false, updates: [] }
  }
  let applied = false
  const updates: { window: string; granted: number; used: number }[] = []
  for (const item of aggregated) {
    let safeAmount = item.amount
    if (reservedSpec !== undefined) {
      const reserved = reservedSpec.get(item.window)
      if (reserved === undefined || reserved <= 0) continue
      safeAmount = Math.min(item.amount, reserved)
    }
    const existing = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(item.window)
    if (existing === undefined) continue
    const granted = typeof existing.granted === 'number' ? existing.granted : 0
    const used = typeof existing.used === 'number' ? existing.used : 0
    const nextUsed = Math.max(0, used - safeAmount)
    if (nextUsed < used) applied = true
    db.prepare('UPDATE am_budget SET used = MAX(0, used - ?) WHERE window = ?').run(safeAmount, item.window)
    updates.push({ window: item.window, granted, used: nextUsed })
  }
  if (applied && refundKey !== undefined) {
    db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)').run(refundKey, new Date().toISOString())
  }
  return { applied, updates }
}
