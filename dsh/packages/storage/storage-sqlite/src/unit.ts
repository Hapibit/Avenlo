/**
 * One opened SQLite KV unit: prepared per-table statements over the
 * `u_<unit>_<table>` record tables plus this unit's row in the shared
 * `unit_globals` table. Single-record primitives execute as one prepared
 * statement, while {@link SqliteKvUnit.putRecords} and
 * {@link SqliteKvUnit.transaction} batch multiple writes inside an explicit
 * `BEGIN IMMEDIATE` transaction (and savepoints when nested). Write ordering
 * across concurrent callers remains the caller's responsibility per the KV
 * contract.
 * @module @deepseek-ai/dsh-storage-sqlite/unit
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { StorageError } from '@deepseek-ai/dsh-storage'
import type { KvUnit, KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { recordTableName } from './schema.ts'

/** Prepared statements for one declared table. */
interface TableStatements {
  upsert: StatementSync
  remove: StatementSync
  selectAll: StatementSync
}

/** Synchronous write scope passed to {@link SqliteKvUnit.transaction}. */
export interface SqliteKvTransaction {
  /**
   * Upsert one record inside the active transaction.
   * @param table - Declared table name.
   * @param key - Record key.
   * @param value - JSON-serializable record value.
   */
  putRecord(table: string, key: string, value: unknown): void

  /**
   * Upsert multiple records in one declared table inside the active transaction.
   * @param table - Declared table name.
   * @param entries - Iterable of `[key, value]` pairs.
   */
  putRecords(table: string, entries: Iterable<readonly [string, unknown]>): void

  /**
   * Delete one record inside the active transaction.
   * @param table - Declared table name.
   * @param key - Record key.
   */
  deleteRecord(table: string, key: string): void

  /**
   * Replace the unit's global singleton inside the active transaction.
   * @param value - JSON-serializable global value.
   */
  setGlobal(value: unknown): void
}

/**
 * The SQLite {@link KvUnit}. Constructed by the backend AFTER the unit's
 * record tables exist; statements are prepared once here and reused for every
 * primitive. Values are stored as JSON text in the `value` column.
 */
export class SqliteKvUnit implements KvUnit {
  private readonly tables = new Map<string, TableStatements>()
  private readonly globalUpsert: StatementSync | undefined
  private readonly globalSelect: StatementSync | undefined
  private transactionDepth = 0
  private closed = false

  /**
   * @param db - Open database handle owned by the backend (never closed here).
   * @param descriptor - Validated descriptor whose record tables already exist.
   * @param onClose - Backend callback releasing this unit's open-name slot.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly descriptor: KvUnitDescriptor,
    private readonly onClose: () => void,
  ) {
    for (const table of descriptor.tables) {
      // Both name segments are validated against UNIT_NAME_RE by the backend,
      // so the physical identifier is safe to interpolate into statement text.
      const physical = recordTableName(descriptor.name, table)
      this.tables.set(table, {
        upsert: db.prepare(
          `INSERT INTO "${physical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ),
        remove: db.prepare(`DELETE FROM "${physical}" WHERE key = ?`),
        selectAll: db.prepare(`SELECT key, value FROM "${physical}"`),
      })
    }
    this.globalUpsert = descriptor.hasGlobal
      ? db.prepare(
        'INSERT INTO unit_globals (unit, value) VALUES (?, ?) ON CONFLICT(unit) DO UPDATE SET value = excluded.value',
      )
      : undefined
    this.globalSelect = descriptor.hasGlobal
      ? db.prepare('SELECT value FROM unit_globals WHERE unit = ?')
      : undefined
  }

  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
    return this.settle(() => {
      const tables: Record<string, Record<string, unknown>> = {}
      for (const [name, statements] of this.tables) {
        // Null prototype: record keys are arbitrary strings, so '__proto__'
        // must land as an own property instead of mutating the prototype.
        const records: Record<string, unknown> = Object.create(null) as Record<string, unknown>
        for (const row of statements.selectAll.all() as Array<{ key: string; value: string }>) {
          records[row.key] = this.parseValue(row.value, `table '${name}' key '${row.key}'`)
        }
        tables[name] = records
      }
      let global: unknown = null
      if (this.globalSelect !== undefined) {
        const row = this.globalSelect.get(this.descriptor.name) as { value: string } | undefined
        if (row !== undefined) global = this.parseValue(row.value, 'global slot')
      }
      return { tables, global }
    })
  }

  /** Parse one stored value column, mapping bad JSON to `malformed-medium`. */
  private parseValue(text: string, slot: string): unknown {
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new StorageError(
        'malformed-medium',
        `kv unit '${this.descriptor.name}' holds unparsable JSON at ${slot}`,
        { cause: error },
      )
    }
  }

  putRecord(table: string, key: string, value: unknown): Promise<void> {
    return this.settle(() => {
      this.statementsFor(table).upsert.run(key, JSON.stringify(value))
    })
  }

  /**
   * Upsert multiple records into one declared table inside a single atomic
   * `BEGIN IMMEDIATE` transaction.
   * @param table - Declared table name.
   * @param entries - Iterable of `[key, value]` pairs to upsert.
   * @returns resolution once the transaction commits.
   */
  putRecords(table: string, entries: Iterable<readonly [string, unknown]>): Promise<void> {
    return this.settle(() => {
      const statements = this.statementsFor(table)
      const iterator = entries[Symbol.iterator]()
      const first = iterator.next()
      if (first.done) return
      this.runInTransaction(() => {
        statements.upsert.run(first.value[0], JSON.stringify(first.value[1]))
        for (let next = iterator.next(); !next.done; next = iterator.next()) {
          statements.upsert.run(next.value[0], JSON.stringify(next.value[1]))
        }
      })
    })
  }

  /**
   * Execute a synchronous batch of writes inside one atomic `BEGIN IMMEDIATE`
   * transaction (or nested savepoint). Any throw rolls back every write in the
   * batch and rejects the returned promise.
   * @param fn - Synchronous callback receiving the transactional write scope.
   * @returns the value returned by `fn` once the transaction commits.
   */
  transaction<T>(fn: (tx: SqliteKvTransaction) => T): Promise<T> {
    return this.settle(() => this.runInTransaction(() => {
      const tx: SqliteKvTransaction = {
        putRecord: (table, key, value) => {
          this.ensureOpen()
          this.statementsFor(table).upsert.run(key, JSON.stringify(value))
        },
        putRecords: (table, entries) => {
          this.ensureOpen()
          const statements = this.statementsFor(table)
          for (const [key, value] of entries) {
            statements.upsert.run(key, JSON.stringify(value))
          }
        },
        deleteRecord: (table, key) => {
          this.ensureOpen()
          this.statementsFor(table).remove.run(key)
        },
        setGlobal: (value) => {
          this.ensureOpen()
          if (this.globalUpsert === undefined) {
            throw new Error(`kv unit '${this.descriptor.name}' declared no global slot`)
          }
          this.globalUpsert.run(this.descriptor.name, JSON.stringify(value))
        },
      }
      const result = fn(tx)
      if (isThenable(result)) {
        throw new Error(`kv unit '${this.descriptor.name}' transaction callback must be synchronous`)
      }
      return result
    }))
  }

  deleteRecord(table: string, key: string): Promise<void> {
    return this.settle(() => {
      this.statementsFor(table).remove.run(key)
    })
  }

  setGlobal(value: unknown): Promise<void> {
    return this.settle(() => {
      if (this.globalUpsert === undefined) {
        throw new Error(`kv unit '${this.descriptor.name}' declared no global slot`)
      }
      this.globalUpsert.run(this.descriptor.name, JSON.stringify(value))
    })
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.onClose()
    }
    return Promise.resolve()
  }

  /**
   * Run one synchronous primitive behind the closed guard, mapping a throw to
   * a rejection so the Promise-returning contract never throws synchronously.
   */
  private settle<T>(operation: () => T): Promise<T> {
    try {
      this.ensureOpen()
      return Promise.resolve(operation())
    } catch (error) {
      // Non-Error throws can only enter through JSON.stringify propagating a
      // value's own toJSON throw; wrap those, preserve every real Error.
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new StorageError('closed', `kv unit '${this.descriptor.name}' is closed`)
    }
  }

  private statementsFor(table: string): TableStatements {
    const statements = this.tables.get(table)
    if (statements === undefined) {
      throw new Error(`kv unit '${this.descriptor.name}' declared no table '${table}'`)
    }
    return statements
  }

  private runInTransaction<T>(body: () => T): T {
    const depth = this.transactionDepth
    const savepoint = depth > 0 ? `sp_${depth}` : undefined
    let began = false
    try {
      if (savepoint === undefined) {
        this.db.exec('BEGIN IMMEDIATE')
      } else {
        this.db.exec(`SAVEPOINT ${savepoint}`)
      }
      began = true
      this.transactionDepth = depth + 1
      const result = body()
      if (savepoint === undefined) {
        this.db.exec('COMMIT')
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
      }
      return result
    } catch (error) {
      if (began) {
        try {
          if (savepoint === undefined) {
            this.db.exec('ROLLBACK')
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
            this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
          }
        } catch {
          // The original SQLite or callback failure remains the actionable cause.
        }
      }
      throw error
    } finally {
      this.transactionDepth = depth
    }
  }
}

function isThenable(value: unknown): boolean {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
}
