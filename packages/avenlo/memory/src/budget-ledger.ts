/** Hard token & extra-call budget ledger plus SQLite-backed policy epoch tracking (`avenlo-core.sqlite`). */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  AM_BUDGET_SCHEMA_SQL,
  SHARED_AUX_BUDGET_WINDOW_PREFIX,
  SHARED_AUX_DEFAULT_TOKEN_GRANT,
  utcDay,
} from '@deepseek-ai/dsh-avenlo-contracts'
import { openCoreDb, resolveCoreDbPath, type AvenloCoreDbService } from './core-db.ts'
import { pickDefined } from './internal-helpers.ts'
import { reportMemoryUnexpectedFallback } from './ops-log.ts'
import {
  budgetDynamicPreStepBlocks,
  configureTurnDynamicTokenBudget,
  DEFAULT_TURN_DYNAMIC_TOKEN_BUDGET,
  estimateMemoryTokenCount,
} from './prestep-token-budget.ts'
import {
  runMemoryBatchRefund,
  runMemoryBatchReserve,
  runSqliteBatchRefund,
  runSqliteBatchReserve,
  type BudgetBatchRefundSpec,
  type BudgetBatchReserveOutcome,
  type BudgetBatchReserveSpec,
} from './budget-batch-ops.ts'

/** 全站共享后台辅助模型日度预算窗口前缀（按 UTC 日期滚动：`bg:aux:YYYY-MM-DD`）。 */
export const DEFAULT_AUX_BUDGET_WINDOW_PREFIX = SHARED_AUX_BUDGET_WINDOW_PREFIX

/** 后台额外模型调用（巩固、索引扩写、陪伴/预压缩等）默认共享预算窗口前缀（按 UTC 日期滚动）。 */
export const DEFAULT_BACKGROUND_BUDGET_WINDOW = DEFAULT_AUX_BUDGET_WINDOW_PREFIX

/**
 * 解析按 UTC 日期滚动的全站共享后台辅助模型预算窗口名（`bg:aux:YYYY-MM-DD`）。
 * @param now - 可选参考时间（`Date` 或毫秒时间戳），默认取当前系统时间。
 * @returns 当日滚动共享预算窗口标识。
 */
export function resolveDailyAuxBudgetWindow(now: Date | number = Date.now()): string {
  return `${DEFAULT_AUX_BUDGET_WINDOW_PREFIX}:${utcDay(now instanceof Date ? now.getTime() : now)}`
}

/**
 * 解析按 UTC 日期滚动的后台额外调用默认预算窗口名（统一收敛至 `bg:aux:YYYY-MM-DD`）。
 * @param now - 可选参考时间（`Date` 或毫秒时间戳），默认取当前系统时间。
 * @returns 当日滚动预算窗口标识。
 */
export function resolveDailyBackgroundBudgetWindow(now: Date | number = Date.now()): string {
  return resolveDailyAuxBudgetWindow(now)
}

/** 后台额外模型调用默认日度预算上限（150k Token，防止失控消耗）。 */
export const DEFAULT_BACKGROUND_TOKEN_BUDGET = SHARED_AUX_DEFAULT_TOKEN_GRANT

export {
  budgetDynamicPreStepBlocks,
  configureTurnDynamicTokenBudget,
  DEFAULT_TURN_DYNAMIC_TOKEN_BUDGET,
  estimateMemoryTokenCount,
}

/** 单窗口预算快照。 */
export interface BudgetWindowSnapshot {
  readonly window: string
  readonly granted: number
  readonly used: number
  readonly remaining: number
}

/** 整个预算账本的只读汇总快照。 */
export interface BudgetSnapshot {
  readonly policyEpoch: number
  readonly generation: number
  readonly backend: 'sqlite' | 'memory'
  readonly windows: readonly BudgetWindowSnapshot[]
}

/** 原子预算授予结果。 */
export interface BudgetGrantResult {
  readonly applied: boolean
  readonly window: string
  readonly granted: number
  readonly used: number
  readonly remaining: number
}

/** 原子预算预占与扣减结果。 */
export interface BudgetReserveResult {
  readonly allowed: boolean
  readonly deduplicated: boolean
  readonly window: string
  readonly granted: number
  readonly used: number
  readonly remaining: number
  readonly backend?: 'sqlite' | 'memory'
  readonly reason?: string
}

const DEFAULT_SQLITE_RETRY_COOLDOWN_MS = 30_000
const SQLITE_READ_FALLBACK = Symbol('budget-ledger-sqlite-read-fallback')

/** 构造 `BudgetLedger` 的可选依赖。 */
export interface BudgetLedgerOptions {
  /** 测试或调用方传入的已打开 `DatabaseSync` 实例（例如 `:memory:`）。 */
  readonly db?: DatabaseSync
  /** 记忆库目录或 `avenlo-core.sqlite` 路径；存在写入时按需延迟创建。 */
  readonly directory?: string
  /** 可选复用的核心数据库服务实例。 */
  readonly coreDb?: AvenloCoreDbService
  /** 显式强制禁用 SQLite，仅使用进程内内存账本。 */
  readonly inMemoryOnly?: boolean
  /** 可选时钟注入（用于退避冷却恢复判定，默认 `Date.now`）。 */
  readonly now?: () => number
  /** 非争用型 SQLite 写故障（如 `EACCES`/`EPERM`/`SQLITE_READONLY`）的退避冷却毫秒数，默认 30_000ms。 */
  readonly sqliteRetryCooldownMs?: number
}

function normalizePositiveInt(value: number): number | undefined {
  if (!Number.isSafeInteger(value) || value <= 0) return undefined
  return value
}

function normalizeNonNegativeInt(value: number): number | undefined {
  if (!Number.isSafeInteger(value) || value < 0) return undefined
  return value
}

function makeWindowSnapshot(window: string, granted: number, used: number): BudgetWindowSnapshot {
  return { window, granted, used, remaining: Math.max(0, granted - used) }
}

function makeGrantResult(applied: boolean, window: string, granted: number, used: number): BudgetGrantResult {
  return { applied, ...makeWindowSnapshot(window, granted, used) }
}

function makeReserveResult(
  window: string,
  allowed: boolean,
  deduplicated: boolean,
  granted: number,
  used: number,
  backend?: 'sqlite' | 'memory',
  reason?: string,
): BudgetReserveResult {
  return { allowed, deduplicated, ...makeWindowSnapshot(window, granted, used), ...pickDefined({ backend, reason }) }
}

function isTransientSqliteContentionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = 'code' in error && typeof error.code === 'string' ? error.code.toUpperCase() : ''
  const errstr = 'errstr' in error && typeof error.errstr === 'string' ? error.errstr.toLowerCase() : ''
  const message = error.message.toLowerCase()
  return code === 'SQLITE_BUSY'
    || code === 'SQLITE_LOCKED'
    || code === 'EBUSY'
    || errstr.includes('database is locked')
    || errstr.includes('database table is locked')
    || message.includes('database is locked')
    || message.includes('database table is locked')
    || message.includes('sqlite_busy')
    || message.includes('sqlite_locked')
    || message.includes('ebusy')
}

function applyBudgetSchema(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = 5000;\n${AM_BUDGET_SCHEMA_SQL}`)
}

/** 管理策略代次（`policyEpoch`）、窗口额度授予与幂等原子扣减的预算账本。 */
export class BudgetLedger {
  private readonly coreDb: AvenloCoreDbService | undefined
  private readonly inMemoryOnly: boolean
  private readonly now: () => number
  private readonly sqliteRetryCooldownMs: number
  private db: DatabaseSync | undefined
  private sqliteRetryAfterMs = 0
  private memEpoch = 0
  private memGeneration = 0
  private pendingFallbackEpochBumps = 0
  private pendingFallbackGenerationBumps = 0
  private readonly memBudgets = new Map<string, { granted: number; used: number }>()
  private readonly memCredits = new Set<string>()
  private readonly memBatchSpecs = new Map<string, ReadonlyMap<string, number>>()
  private readonly dirtyMemBudgets = new Set<string>()
  private readonly dirtyMemCredits = new Set<string>()
  private readonly explicitGrantedWindows = new Set<string>()
  private closed = false

  constructor(options: BudgetLedgerOptions = {}) {
    this.inMemoryOnly = options.inMemoryOnly === true
      || (options.db === undefined && options.directory === undefined && options.coreDb === undefined)
    this.now = options.now ?? Date.now
    this.sqliteRetryCooldownMs = options.sqliteRetryCooldownMs !== undefined
      && Number.isFinite(options.sqliteRetryCooldownMs)
      && options.sqliteRetryCooldownMs >= 0
      ? Math.trunc(options.sqliteRetryCooldownMs)
      : DEFAULT_SQLITE_RETRY_COOLDOWN_MS
    if (options.db !== undefined) {
      this.db = options.db
      applyBudgetSchema(this.db)
    } else if (!this.inMemoryOnly) {
      this.coreDb = options.coreDb ?? (options.directory !== undefined ? openCoreDb(options.directory) : undefined)
    }
  }

  private isSqliteCoolingDown(): boolean {
    return this.sqliteRetryAfterMs > 0 && this.now() < this.sqliteRetryAfterMs
  }

  /** 判断指定窗口是否在本账本生命周期内被显式 `grant` 授信过。 */
  hasExplicitWindowGrant(window: string): boolean {
    return this.explicitGrantedWindows.has(window)
  }

  /** 在外部已开启的 `BEGIN IMMEDIATE` 事务内原子递增 `am_state.epoch`（供单事务忘却复用）。 */
  bumpPolicyEpochInTx(_db: DatabaseSync, prepare: (sql: string) => StatementSync): number {
    prepare('INSERT OR IGNORE INTO am_state (id, epoch, generation) VALUES (1, 0, 0)').run()
    if (this.memEpoch > 0 || this.memGeneration > 0) {
      prepare('UPDATE am_state SET epoch = MAX(epoch, ?), generation = MAX(generation, ?) WHERE id = 1')
        .run(this.memEpoch, this.memGeneration)
    }
    prepare('UPDATE am_state SET epoch = epoch + 1, generation = generation + 1 WHERE id = 1').run()
    const row = prepare('SELECT epoch FROM am_state WHERE id = 1').get() as { epoch?: number } | undefined
    return typeof row?.epoch === 'number' ? row.epoch : this.memEpoch + 1
  }

  private syncEffectiveEpochState(
    dbEpoch: number | undefined,
    dbGeneration: number | undefined,
  ): { readonly policyEpoch: number; readonly generation: number } {
    const policyEpoch = typeof dbEpoch === 'number'
      ? Math.max(dbEpoch + this.pendingFallbackEpochBumps, this.memEpoch)
      : this.memEpoch
    const generation = typeof dbGeneration === 'number'
      ? Math.max(dbGeneration + this.pendingFallbackGenerationBumps, this.memGeneration)
      : this.memGeneration
    this.memEpoch = Math.max(this.memEpoch, policyEpoch)
    this.memGeneration = Math.max(this.memGeneration, generation)
    return { policyEpoch, generation }
  }

  private withDb<T>(forWrite: boolean, fallback: () => T, fn: (db: DatabaseSync) => T): T {
    if (this.closed || this.inMemoryOnly || this.isSqliteCoolingDown()) return fallback()
    if (this.db !== undefined) return fn(this.db)
    if (this.coreDb === undefined) return fallback()
    try {
      if (!forWrite) {
        const outcome = this.coreDb.withRead<T | typeof SQLITE_READ_FALLBACK>((db, prepare) => {
          if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'am_state'").get() === undefined) {
            return SQLITE_READ_FALLBACK
          }
          return fn(db)
        }, SQLITE_READ_FALLBACK)
        if (outcome === SQLITE_READ_FALLBACK) return fallback()
        return outcome
      }
      const outcome = this.coreDb.withImmediateTx((db) => {
        const pendingEpoch = this.pendingFallbackEpochBumps
        const pendingGen = this.pendingFallbackGenerationBumps
        if (pendingEpoch > 0 || pendingGen > 0 || this.memEpoch > 0 || this.memGeneration > 0) {
          db.prepare('INSERT OR IGNORE INTO am_state (id, epoch, generation) VALUES (1, 0, 0)').run()
          if (pendingEpoch > 0 || pendingGen > 0) {
            db.prepare('UPDATE am_state SET epoch = MAX(epoch + ?, ?), generation = MAX(generation + ?, ?) WHERE id = 1')
              .run(pendingEpoch, this.memEpoch, pendingGen, this.memGeneration)
          } else {
            db.prepare('UPDATE am_state SET epoch = MAX(epoch, ?), generation = MAX(generation, ?) WHERE id = 1')
              .run(this.memEpoch, this.memGeneration)
          }
        }
        for (const win of this.dirtyMemBudgets) {
          const entry = this.memBudgets.get(win)
          if (entry !== undefined) {
            db.prepare('INSERT OR IGNORE INTO am_budget (window, granted, used) VALUES (?, ?, ?)')
              .run(win, entry.granted, entry.used)
          }
        }
        for (const creditId of this.dirtyMemCredits) {
          db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)')
            .run(creditId, new Date().toISOString())
        }
        const value = fn(db)
        const stateRow = db.prepare('SELECT epoch, generation FROM am_state WHERE id = 1').get()
        return {
          value,
          epoch: typeof stateRow?.epoch === 'number' ? stateRow.epoch : undefined,
          generation: typeof stateRow?.generation === 'number' ? stateRow.generation : undefined,
        }
      })
      this.pendingFallbackEpochBumps = 0
      this.pendingFallbackGenerationBumps = 0
      this.dirtyMemBudgets.clear()
      this.dirtyMemCredits.clear()
      this.sqliteRetryAfterMs = 0
      if (outcome.epoch !== undefined) this.memEpoch = Math.max(this.memEpoch, outcome.epoch)
      if (outcome.generation !== undefined) this.memGeneration = Math.max(this.memGeneration, outcome.generation)
      return outcome.value
    } catch (error: unknown) {
      if (forWrite) {
        if (!isTransientSqliteContentionError(error)) {
          this.sqliteRetryAfterMs = this.now() + this.sqliteRetryCooldownMs
        }
        reportMemoryUnexpectedFallback('budget-ledger sqlite write fallback', error)
      }
      return fallback()
    }
  }

  private runInTx<T>(db: DatabaseSync, immediate: boolean, fn: () => T): T {
    if (this.coreDb !== undefined && this.db === undefined) return fn()
    db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const res = fn()
      db.exec('COMMIT')
      return res
    } catch (error: unknown) {
      try {
        db.exec('ROLLBACK')
      } catch (rollbackError: unknown) {
        reportMemoryUnexpectedFallback('budget-ledger rollback', rollbackError)
      }
      throw error
    }
  }

  /**
   * 读取当前持久化或内存中的策略代次序号（`policyEpoch`）。
   * @returns 当前单调非负整数策略代次。
   */
  getPolicyEpoch(): number {
    return this.snapshotEpoch().policyEpoch
  }

  /**
   * 读取当前代次序号（`generation`）。
   * @returns 当前代次整数。
   */
  getGeneration(): number {
    return this.snapshotEpoch().generation
  }

  /**
   * 获取 `policyEpoch` 与 `generation` 的原子快照。
   * @returns 当前状态代次快照。
   */
  snapshotEpoch(): { readonly policyEpoch: number; readonly generation: number } {
    return this.withDb(false, () => ({ policyEpoch: this.memEpoch, generation: this.memGeneration }), (db) => {
      const row = db.prepare('SELECT epoch, generation FROM am_state WHERE id = 1').get()
      return this.syncEffectiveEpochState(
        typeof row?.epoch === 'number' ? row.epoch : undefined,
        typeof row?.generation === 'number' ? row.generation : undefined,
      )
    })
  }

  /**
   * 原子递增策略代次（`policyEpoch`），用于忘记/撤回/隐私滤镜变更后失效在途后台写入。
   * @returns 递增后的最新策略代次。
   */
  bumpPolicyEpoch(): number {
    const wasCoolingDown = this.isSqliteCoolingDown()
    const res = this.withDb<{ readonly epoch: number; readonly generation?: number }>(true, () => {
      if (!this.inMemoryOnly && this.coreDb !== undefined && !this.closed && !wasCoolingDown && this.pendingFallbackEpochBumps === 0) {
        const current = this.coreDb.withRead((db, prepare) => {
          if (prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'am_state'").get() === undefined) {
            return undefined
          }
          const row = db.prepare('SELECT epoch, generation FROM am_state WHERE id = 1').get()
          return {
            epoch: typeof row?.epoch === 'number' ? row.epoch : undefined,
            generation: typeof row?.generation === 'number' ? row.generation : undefined,
          }
        }, undefined)
        if (current?.epoch !== undefined) this.memEpoch = Math.max(this.memEpoch, current.epoch)
        if (current?.generation !== undefined) this.memGeneration = Math.max(this.memGeneration, current.generation)
      }
      this.memEpoch += 1
      this.memGeneration += 1
      if (!this.inMemoryOnly && !this.closed) {
        this.pendingFallbackEpochBumps += 1
        this.pendingFallbackGenerationBumps += 1
      }
      return { epoch: this.memEpoch }
    }, db => this.runInTx(db, true, () => {
      db.prepare('INSERT OR IGNORE INTO am_state (id, epoch, generation) VALUES (1, 0, 0)').run()
      db.prepare('UPDATE am_state SET epoch = epoch + 1, generation = generation + 1 WHERE id = 1').run()
      const row = db.prepare('SELECT epoch, generation FROM am_state WHERE id = 1').get()
      const epoch = typeof row?.epoch === 'number' ? row.epoch : this.memEpoch + 1
      const generation = typeof row?.generation === 'number' ? row.generation : this.memGeneration + 1
      return { epoch, generation }
    }))
    if (res.generation !== undefined) {
      this.memEpoch = Math.max(this.memEpoch, res.epoch)
      this.memGeneration = Math.max(this.memGeneration, res.generation)
    }
    return res.epoch
  }

  /**
   * 按窗口与封顶上限原子授予预算；传入已存在 `creditId` 时幂等跳过重复加额。
   * @param window - 预算窗口标识（如 `bg:aux` 或日期窗口）。
   * @param amount - 本次请求新增额度（非负整数）。
   * @param cap - 窗口累计授信硬封顶（非负整数）。
   * @param creditId - 可选幂等授信键，用于防止重试刷爆额度。
   * @returns 授予是否实际生效及最新窗口余量。
   */
  grant(window: string, amount: number, cap: number, creditId?: string): BudgetGrantResult {
    const safeAmount = normalizeNonNegativeInt(amount)
    const safeCap = normalizeNonNegativeInt(cap)
    if (window.trim().length === 0 || safeAmount === undefined || safeCap === undefined) {
      throw new RangeError('memory: invalid budget grant parameters')
    }
    const outcome = this.withDb<{ readonly result: BudgetGrantResult; readonly committedSqlite: boolean }>(true, () => {
      if (!this.inMemoryOnly) return { result: makeGrantResult(false, window, 0, 0), committedSqlite: false }
      const creditKey = creditId === undefined ? undefined : `grant:${creditId}`
      if (creditKey !== undefined && this.memCredits.has(creditKey)) {
        const cur = this.memBudgets.get(window) ?? { granted: 0, used: 0 }
        return { result: makeGrantResult(false, window, cur.granted, cur.used), committedSqlite: false }
      }
      if (creditKey !== undefined) { this.memCredits.add(creditKey); this.dirtyMemCredits.add(creditKey) }
      const prev = this.memBudgets.get(window) ?? { granted: 0, used: 0 }
      const nextGranted = Math.max(prev.used, Math.min(safeCap, prev.granted + safeAmount))
      this.memBudgets.set(window, { granted: nextGranted, used: prev.used })
      this.dirtyMemBudgets.add(window)
      this.explicitGrantedWindows.add(window)
      return { result: makeGrantResult(true, window, nextGranted, prev.used), committedSqlite: false }
    }, db => this.runInTx(db, true, () => {
      if (creditId !== undefined) {
        const inserted = db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)')
          .run(`grant:${creditId}`, new Date().toISOString())
        if (Number(inserted.changes) === 0) {
          const existing = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window)
          const g = typeof existing?.granted === 'number' ? existing.granted : 0
          const u = typeof existing?.used === 'number' ? existing.used : 0
          return { result: makeGrantResult(false, window, g, u), committedSqlite: true }
        }
      }
      const existing = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window)
      const curGranted = typeof existing?.granted === 'number' ? existing.granted : 0
      const curUsed = typeof existing?.used === 'number' ? existing.used : 0
      const nextGranted = Math.max(curUsed, Math.min(safeCap, curGranted + safeAmount))
      db.prepare(
        'INSERT INTO am_budget (window, granted, used) VALUES (?, ?, 0) '
        + 'ON CONFLICT(window) DO UPDATE SET granted = excluded.granted',
      ).run(window, nextGranted)
      return { result: makeGrantResult(true, window, nextGranted, curUsed), committedSqlite: true }
    }))
    if (outcome.committedSqlite) {
      this.explicitGrantedWindows.add(window)
      if (outcome.result.applied) {
        this.memBudgets.set(window, { granted: outcome.result.granted, used: outcome.result.used })
      }
    }
    return outcome.result
  }

  /**
   * 原子预占并扣减预算额度；若提供相同 `creditId` 且先前已成功扣减，则幂等放行且不重复计费。
   * @param window - 预算窗口标识。
   * @param cost - 本次请求需要预占的正整数代价。
   * @param creditId - 可选幂等消费键；重试同一键不会二次扣减。
   * @returns 扣减结果（`allowed`、`deduplicated` 与窗口余量）。
   */
  reserve(window: string, cost: number, creditId?: string): BudgetReserveResult {
    const safeCost = normalizePositiveInt(cost)
    if (window.trim().length === 0 || safeCost === undefined) {
      return makeReserveResult(window, false, false, 0, 0)
    }
    const unavailable = (): BudgetReserveResult => makeReserveResult(window, false, false, 0, 0, 'memory', 'ledger-unavailable')
    if (this.closed || (!this.inMemoryOnly && this.isSqliteCoolingDown())) return unavailable()
    const res = this.withDb(true, () => {
      if (!this.inMemoryOnly) return unavailable()
      const creditKey = creditId === undefined ? undefined : `reserve:${creditId}`
      const entry = this.memBudgets.get(window) ?? { granted: 0, used: 0 }
      if (creditKey !== undefined && this.memCredits.has(creditKey)) {
        return makeReserveResult(window, true, true, entry.granted, entry.used, 'memory')
      }
      if (entry.granted - entry.used < safeCost) {
        return makeReserveResult(window, false, false, entry.granted, entry.used, 'memory')
      }
      const nextUsed = entry.used + safeCost
      this.memBudgets.set(window, { granted: entry.granted, used: nextUsed })
      this.dirtyMemBudgets.add(window)
      if (creditKey !== undefined) { this.memCredits.add(creditKey); this.dirtyMemCredits.add(creditKey) }
      return makeReserveResult(window, true, false, entry.granted, nextUsed, 'memory')
    }, db => this.runInTx(db, true, () => {
      const creditKey = creditId === undefined ? undefined : `reserve:${creditId}`
      const existing = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window)
      const granted = typeof existing?.granted === 'number' ? existing.granted : 0
      const used = typeof existing?.used === 'number' ? existing.used : 0
      if (creditKey !== undefined && db.prepare('SELECT id FROM am_credit WHERE id = ?').get(creditKey) !== undefined) {
        return makeReserveResult(window, true, true, granted, used, 'sqlite')
      }
      const updated = db.prepare(
        'UPDATE am_budget SET used = used + ? WHERE window = ? AND granted - used >= ?',
      ).run(safeCost, window, safeCost)
      if (Number(updated.changes) !== 1) return makeReserveResult(window, false, false, granted, used, 'sqlite')
      if (creditKey !== undefined) {
        db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)').run(creditKey, new Date().toISOString())
      }
      return makeReserveResult(window, true, false, granted, used + safeCost, 'sqlite')
    }))
    if (res.backend === 'sqlite' && res.allowed && !res.deduplicated) {
      this.memBudgets.set(window, { granted: res.granted, used: res.used })
    }
    return res
  }

  /**
   * 原子退还指定窗口内先前预占但未实际消耗的额度；传入已存在 `creditId` 时幂等跳过重复退还。
   * @param window - 预算窗口标识。
   * @param amount - 待退还的正整数额度。
   * @param creditId - 可选幂等退还键，防止重复退还造成超发额度。
   * @returns 若实际减少了窗口已用额度则返回 `true`，否则返回 `false`。
   */
  refund(window: string, amount: number, creditId?: string): boolean {
    const safeAmount = normalizePositiveInt(amount)
    if (window.trim().length === 0 || safeAmount === undefined) return false
    if (this.closed || (!this.inMemoryOnly && this.isSqliteCoolingDown())) return false
    const res = this.withDb<{
      readonly applied: boolean
      readonly backend: 'sqlite' | 'memory'
      readonly granted?: number
      readonly nextUsed?: number
    }>(true, () => {
      if (!this.inMemoryOnly) return { applied: false, backend: 'memory' }
      const creditKey = creditId === undefined ? undefined : `refund:${creditId}`
      if (creditKey !== undefined && this.memCredits.has(creditKey)) {
        return { applied: false, backend: 'memory' }
      }
      const entry = this.memBudgets.get(window)
      if (entry === undefined) return { applied: false, backend: 'memory' }
      const nextUsed = Math.max(0, entry.used - safeAmount)
      if (creditKey !== undefined) {
        this.memCredits.add(creditKey)
        this.dirtyMemCredits.add(creditKey)
      }
      this.memBudgets.set(window, { granted: entry.granted, used: nextUsed })
      this.dirtyMemBudgets.add(window)
      return { applied: nextUsed < entry.used, backend: 'memory' }
    }, db => this.runInTx(db, true, () => {
      const creditKey = creditId === undefined ? undefined : `refund:${creditId}`
      if (creditKey !== undefined) {
        const seen = db.prepare('SELECT id FROM am_credit WHERE id = ?').get(creditKey)
        if (seen !== undefined) return { applied: false, backend: 'sqlite' as const }
      }
      const existing = db.prepare('SELECT granted, used FROM am_budget WHERE window = ?').get(window)
      if (existing === undefined) return { applied: false, backend: 'sqlite' as const }
      const granted = typeof existing.granted === 'number' ? existing.granted : 0
      const used = typeof existing.used === 'number' ? existing.used : 0
      const nextUsed = Math.max(0, used - safeAmount)
      if (creditKey !== undefined) {
        db.prepare('INSERT OR IGNORE INTO am_credit (id, created_at) VALUES (?, ?)')
          .run(creditKey, new Date().toISOString())
      }
      db.prepare('UPDATE am_budget SET used = MAX(0, used - ?) WHERE window = ?').run(safeAmount, window)
      return { applied: nextUsed < used, backend: 'sqlite' as const, granted, nextUsed }
    }))
    if (res.backend === 'sqlite' && res.granted !== undefined && res.nextUsed !== undefined) {
      this.memBudgets.set(window, { granted: res.granted, used: res.nextUsed })
    }
    return res.applied
  }

  /**
   * 在单次 `BEGIN IMMEDIATE` 事务中原子预占多个预算窗口（全成功或全零变更，按单一 `creditId` 幂等去重）。
   * @param items - 待同时校验与扣减的窗口列表。
   * @param creditId - 可选复合幂等消费键。
   * @returns 原子多窗口预占结果与各窗口余额快照。
   */
  reserveBatch(items: readonly BudgetBatchReserveSpec[], creditId?: string): BudgetBatchReserveOutcome {
    const normalized: BudgetBatchReserveSpec[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (item === undefined) continue
      const w = item.window.trim(), c = normalizePositiveInt(item.cost)
      const g = item.defaultGrant === undefined ? undefined : normalizeNonNegativeInt(item.defaultGrant)
      if (w.length === 0 || c === undefined) {
        return { allowed: false, deduplicated: false, failedIndex: i, backend: 'memory', results: items.map(x => makeReserveResult(x.window, false, false, 0, 0)) }
      }
      normalized.push({ window: w, cost: c, ...(g === undefined ? {} : { defaultGrant: g }) })
    }
    const unavailable = (): BudgetBatchReserveOutcome => ({
      allowed: false, deduplicated: false, failedIndex: 0, reason: 'ledger-unavailable', backend: 'memory',
      results: normalized.map(x => makeReserveResult(x.window, false, false, 0, 0, 'memory', 'ledger-unavailable')),
    })
    if (normalized.length === 0 || this.closed || (!this.inMemoryOnly && this.isSqliteCoolingDown())) return unavailable()
    const creditKey = creditId === undefined ? undefined : `reserve-batch:${creditId}`
    const mem = {
      budgets: this.memBudgets, dirtyBudgets: this.dirtyMemBudgets,
      credits: this.memCredits, dirtyCredits: this.dirtyMemCredits,
      batchSpecs: this.memBatchSpecs,
    }
    const outcome = this.withDb<BudgetBatchReserveOutcome>(
      true,
      () => (this.inMemoryOnly ? runMemoryBatchReserve(mem, normalized, creditKey) : unavailable()),
      db => this.runInTx(db, true, () => runSqliteBatchReserve(db, normalized, creditKey)),
    )
    if (outcome.backend === 'sqlite' && outcome.allowed && !outcome.deduplicated) {
      for (const r of outcome.results) this.memBudgets.set(r.window, { granted: r.granted, used: r.used })
    }
    return outcome
  }

  /**
   * 在单次 `BEGIN IMMEDIATE` 事务中原子退还多个预算窗口（严格要求匹配已提交的 `creditId` 且不重复退还）。
   * @param items - 待退还窗口与正整数额度列表。
   * @param creditId - 可选复合幂等键。
   * @returns 至少一个窗口实际完成退还时返回 `true`。
   */
  refundBatch(items: readonly BudgetBatchRefundSpec[], creditId?: string): boolean {
    const normalized: BudgetBatchRefundSpec[] = []
    for (const item of items) {
      const w = item.window.trim(), a = normalizePositiveInt(item.amount)
      if (w.length === 0 || a === undefined) return false
      normalized.push({ window: w, amount: a })
    }
    if (normalized.length === 0 || this.closed || (!this.inMemoryOnly && this.isSqliteCoolingDown())) return false
    const reserveKey = creditId === undefined ? undefined : `reserve-batch:${creditId}`
    const refundKey = creditId === undefined ? undefined : `refund-batch:${creditId}`
    const mem = {
      budgets: this.memBudgets, dirtyBudgets: this.dirtyMemBudgets,
      credits: this.memCredits, dirtyCredits: this.dirtyMemCredits,
      batchSpecs: this.memBatchSpecs,
    }
    type BatchRefundTxResult = {
      readonly applied: boolean
      readonly backend: 'sqlite' | 'memory'
      readonly updates: readonly { window: string; granted: number; used: number }[]
    }
    const res = this.withDb<BatchRefundTxResult>(
      true,
      () => ({ applied: this.inMemoryOnly ? runMemoryBatchRefund(mem, normalized, reserveKey, refundKey) : false, backend: 'memory', updates: [] }),
      db => this.runInTx(db, true, () => ({ ...runSqliteBatchRefund(db, normalized, reserveKey, refundKey), backend: 'sqlite' })),
    )
    if (res.backend === 'sqlite') {
      for (const u of res.updates) this.memBudgets.set(u.window, { granted: u.granted, used: u.used })
    }
    return res.applied
  }

  /**
   * 仅当指定窗口尚未建账时，为其初始化默认基线额度，避免覆盖测试或宿主显式配额。
   * @param window - 预算窗口标识。
   * @param defaultGrant - 默认初始授信额度。
   */
  ensureDefaultWindowGrant(window: string, defaultGrant: number): void {
    const safeGrant = normalizeNonNegativeInt(defaultGrant)
    if (safeGrant === undefined || window.trim().length === 0) return
    if (this.closed) return
    if (this.inMemoryOnly) {
      if (!this.memBudgets.has(window)) {
        this.memBudgets.set(window, { granted: safeGrant, used: 0 })
        this.dirtyMemBudgets.add(window)
      }
      return
    }
    if (this.isSqliteCoolingDown()) return
    const alreadyExists = this.withDb(
      false,
      () => false,
      db => db.prepare('SELECT 1 FROM am_budget WHERE window = ?').get(window) !== undefined,
    )
    if (alreadyExists) return
    this.withDb(true, () => {}, (db) => {
      this.runInTx(db, true, () => {
        db.prepare('INSERT OR IGNORE INTO am_budget (window, granted, used) VALUES (?, ?, 0)').run(window, safeGrant)
      })
    })
  }

  /**
   * 读取所有窗口或指定窗口的只读预算快照。
   * @param window - 可选窗口筛选键；省略时返回全部窗口快照。
   * @returns 当前策略代次、代次计数与各窗口余额快照。
   */
  getBudgetSnapshot(window?: string): BudgetSnapshot {
    return this.withDb<BudgetSnapshot>(false, () => {
      const entries = window === undefined
        ? [...this.memBudgets.entries()]
        : (() => {
          const item = this.memBudgets.get(window)
          return item === undefined ? [] : [[window, item] as const]
        })()
      return {
        policyEpoch: this.memEpoch,
        generation: this.memGeneration,
        backend: 'memory',
        windows: entries.map(([win, item]) => makeWindowSnapshot(win, item.granted, item.used)),
      }
    }, (db) => {
      const stateRow = db.prepare('SELECT epoch, generation FROM am_state WHERE id = 1').get()
      const { policyEpoch, generation } = this.syncEffectiveEpochState(
        typeof stateRow?.epoch === 'number' ? stateRow.epoch : undefined,
        typeof stateRow?.generation === 'number' ? stateRow.generation : undefined,
      )
      const rows = window === undefined
        ? db.prepare('SELECT window, granted, used FROM am_budget ORDER BY window ASC').all()
        : db.prepare('SELECT window, granted, used FROM am_budget WHERE window = ?').all(window)
      const windows: BudgetWindowSnapshot[] = []
      for (const row of rows) {
        if (typeof row.window !== 'string' || typeof row.granted !== 'number' || typeof row.used !== 'number') continue
        windows.push(makeWindowSnapshot(row.window, row.granted, row.used))
      }
      return { policyEpoch, generation, backend: 'sqlite', windows }
    })
  }

  /** 标记账本关闭（共享核心连接由 `AvenloCoreDbService` 统一释放）。 */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db = undefined
  }
}

const MAX_STORE_LEDGER_POOL = 16
const storeLedgerPool = new Map<string, BudgetLedger>()
const contextLedgerWeakMap = new WeakMap<object, BudgetLedger>()
const storeObjLedgerWeakMap = new WeakMap<object, BudgetLedger>()
let activeBackgroundLedgerOverride: BudgetLedger | undefined
let defaultBackgroundLedger = new BudgetLedger({ inMemoryOnly: true })
let exitCleanupRegistered = false

function ensureExitCleanup(): void {
  if (exitCleanupRegistered) return
  exitCleanupRegistered = true
  process.once('exit', () => {
    for (const ledger of storeLedgerPool.values()) ledger.close()
    storeLedgerPool.clear()
  })
}

/**
 * 获取或创建绑定到指定记忆目录的持久化预算账本实例（有界 LRU 池上限 16，惰性建库，兼容 Plan 只读模式）。
 * @param directoryOrDbPath - 记忆库根目录或核心数据库路径。
 * @returns 共享的目录级 `BudgetLedger` 实例。
 */
export function getOrCreateStoreBudgetLedger(directoryOrDbPath: string): BudgetLedger {
  const key = resolveCoreDbPath(directoryOrDbPath)
  const existing = storeLedgerPool.get(key)
  if (existing !== undefined) {
    storeLedgerPool.delete(key)
    storeLedgerPool.set(key, existing)
    return existing
  }
  ensureExitCleanup()
  while (storeLedgerPool.size >= MAX_STORE_LEDGER_POOL) {
    const oldestKey = storeLedgerPool.keys().next().value
    if (oldestKey === undefined) break
    storeLedgerPool.get(oldestKey)?.close()
    storeLedgerPool.delete(oldestKey)
  }
  const ledger = new BudgetLedger({ directory: key })
  storeLedgerPool.set(key, ledger)
  return ledger
}

/**
 * 关闭并从进程池移除指定记忆目录或数据库路径的预算账本句柄。
 * @param directoryOrDbPath - 记忆库根目录或核心数据库路径。
 */
export function closeStoreBudgetLedger(directoryOrDbPath: string): void {
  const key = resolveCoreDbPath(directoryOrDbPath)
  const existing = storeLedgerPool.get(key)
  if (existing === undefined) return
  storeLedgerPool.delete(key)
  existing.close()
}

/**
 * 将宿主 `Context` 或 `MemoryStore` 对象关联到特定 `BudgetLedger` 供后台调用路径读取。
 * @param owner - `Context` 或 `MemoryStore` 实例引用。
 * @param ledger - 目标预算账本。
 */
export function bindBudgetLedgerOwner(owner: object, ledger: BudgetLedger): void {
  if (owner instanceof Object) {
    contextLedgerWeakMap.set(owner, ledger)
    storeObjLedgerWeakMap.set(owner, ledger)
  }
}

/**
 * 覆盖或重置进程级默认后台额外调用预算账本（主要用于确定性配额测试与宿主注入）。
 * @param ledger - 自定义预算账本，传 `undefined` 时重置为干净的默认内存账本。
 */
export function configureBackgroundBudgetLedger(ledger: BudgetLedger | undefined): void {
  activeBackgroundLedgerOverride = ledger
  if (ledger === undefined) {
    defaultBackgroundLedger = new BudgetLedger({ inMemoryOnly: true })
  }
}

/** 后台预算账本定位源参数。 */
export interface BackgroundBudgetLedgerSource {
  readonly ledger?: BudgetLedger
  readonly storeDirectory?: string
  readonly store?: object
  readonly ctx?: object
}

/**
 * 解析后台额外模型调用当前适用的预算账本（按显式覆盖 -> Store 目录 -> Context 绑定 -> 进程默认）。
 * @param options - 可选 Store、目录路径、Context 或显式账本。
 * @returns 解析到的 `BudgetLedger` 实例。
 */
export function resolveActiveBackgroundBudgetLedger(options?: BackgroundBudgetLedgerSource): BudgetLedger {
  if (options?.ledger !== undefined) return options.ledger
  if (activeBackgroundLedgerOverride !== undefined) return activeBackgroundLedgerOverride
  if (options?.storeDirectory !== undefined) return getOrCreateStoreBudgetLedger(options.storeDirectory)
  if (options?.store !== undefined) {
    const storeBound = storeObjLedgerWeakMap.get(options.store)
    if (storeBound !== undefined) return storeBound
  }
  if (options?.ctx !== undefined) {
    const ctxBound = contextLedgerWeakMap.get(options.ctx)
    if (ctxBound !== undefined) return ctxBound
  }
  return defaultBackgroundLedger
}

/**
 * 解析当前生效的后台模型调用预算窗口（优先显式窗口，其次兼容已显式授额的遗留默认窗口，否则按 UTC 日切窗口）。
 * @param ledger - 目标预算账本实例。
 * @param explicitWindow - 调用方显式指定的窗口名（未指定时自动解析）。
 * @returns 解析后用于扣减或退还的预算窗口名称。
 */
function resolveEffectiveBackgroundWindow(ledger: BudgetLedger, explicitWindow: string | undefined): string {
  if (explicitWindow !== undefined) return explicitWindow
  const dailyWindow = resolveDailyBackgroundBudgetWindow()
  const hasDailyWindow = ledger.getBudgetSnapshot(dailyWindow).windows.length > 0
  return !hasDailyWindow && ledger.hasExplicitWindowGrant(DEFAULT_BACKGROUND_BUDGET_WINDOW)
    ? DEFAULT_BACKGROUND_BUDGET_WINDOW
    : dailyWindow
}

/**
 * 在后台额外模型调用（`tryBackgroundText` / `enrichMemoryCardsWithModel`）前执行原子预算预占。
 * @param options - 账本来源、窗口名、消费估值及可选幂等键配置。
 * @returns 预算扣减结果；配额耗尽时返回 `allowed: false`。
 */
export function reserveBackgroundExtraCall(options: BackgroundBudgetLedgerSource & {
  readonly window?: string
  readonly estimatedCost: number
  readonly creditId?: string
  readonly defaultGrant?: number
}): BudgetReserveResult {
  const ledger = resolveActiveBackgroundBudgetLedger(pickDefined({
    ledger: options.ledger, storeDirectory: options.storeDirectory, store: options.store, ctx: options.ctx,
  }))
  const window = resolveEffectiveBackgroundWindow(ledger, options.window)
  ledger.ensureDefaultWindowGrant(window, options.defaultGrant ?? DEFAULT_BACKGROUND_TOKEN_BUDGET)
  return ledger.reserve(window, Math.max(1, Math.ceil(options.estimatedCost)), options.creditId)
}

/**
 * 退还先前预占但未实际消耗的后台额外模型调用额度（支持 `creditId` 幂等防重复退还）。
 * @param options - 账本来源、窗口名、退还额度及可选幂等键配置。
 * @returns 若实际减少了已用额度则返回 `true`，否则返回 `false`。
 */
export function refundBackgroundExtraCall(options: BackgroundBudgetLedgerSource & {
  readonly window?: string
  readonly amount: number
  readonly creditId?: string
}): boolean {
  if (!Number.isFinite(options.amount) || options.amount <= 0) return false
  const ledger = resolveActiveBackgroundBudgetLedger(pickDefined({
    ledger: options.ledger, storeDirectory: options.storeDirectory, store: options.store, ctx: options.ctx,
  }))
  return ledger.refund(resolveEffectiveBackgroundWindow(ledger, options.window), Math.ceil(options.amount), options.creditId)
}

export { resolveEffectiveBackgroundWindow }
