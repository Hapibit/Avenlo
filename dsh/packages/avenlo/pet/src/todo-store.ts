/**
 * 基于 `avenlo-core.sqlite` 统一因果承诺表（`commitments` `kind = 'todo'` + `commitment_tombstones`）的个人待办存储：
 * - 完成或删除待办时在同一个 `BEGIN IMMEDIATE` 事务中写 `resolved_at` 与 `commitment_tombstones`；
 * - 带 `utteranceStartedAt` 的新建请求在同事务内校验 `commitment_tombstones` 与已完结 `commitments`，彻底阻止僵尸复活；
 * - 变更时广播 `'commitments'` 领域事件，并监听同库 `'commitments'` 事件保持 `cachedUpcoming()` 实时同步。
 */
import { randomUUID } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import { openPetCoreDb, PetCoreDb } from './core-db-client.ts'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { isNearDuplicateIntent } from './prospective-intents.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { isRecord, stripAsciiControls } from './shared.ts'
import { normalizeTodoDueAt, normalizeTodoText, parseTodoRecord, sortTodos, type TodoPatch, type TodoRecord } from './todo-types.ts'

export type { TodoPatch } from './todo-types.ts'

/** Input accepted when creating a personal to-do (with optional causal utterance timestamp). */
export interface CreateTodoInput {
  readonly text: string
  readonly dueAt: number | null
  readonly utteranceStartedAt?: number
  readonly source?: string
}

/** 跨包统一承诺归一化键（与 `memory` / `companion` 口径逐字对齐）。 */
export function normalizeCommitmentKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').trim()
}

function rowToTodoRecord(raw: unknown): TodoRecord {
  if (!isRecord(raw)) throw new Error('Invalid todo record')
  const status = raw['status']
  const done = status === 'done'
  const resolvedAt = typeof raw['resolved_at'] === 'number' && Number.isFinite(raw['resolved_at']) ? raw['resolved_at'] : null
  const parsed = parseTodoRecord({
    id: raw['id'],
    text: raw['text'],
    dueAt: raw['due_at'] ?? null,
    done,
    createdAt: raw['created_at'],
    updatedAt: raw['updated_at'],
    completedAt: done ? (resolvedAt ?? raw['updated_at']) : null,
    lastRemindedAt: raw['last_reminded_at'] ?? null,
  })
  if (
    parsed === null
    || raw['text'] !== parsed.text
    || (raw['due_at'] ?? null) !== parsed.dueAt
    || (raw['last_reminded_at'] ?? null) !== parsed.lastRemindedAt
    || typeof raw['created_at'] !== 'number'
    || typeof raw['updated_at'] !== 'number'
  ) {
    throw new Error('Invalid todo record')
  }
  return parsed
}

function readTodosInTx(prepare: (sql: string) => StatementSync): TodoRecord[] {
  const rows = prepare(
    `SELECT id, text, due_at, status, created_at, updated_at, resolved_at, last_reminded_at
     FROM commitments
     WHERE kind = 'todo' AND status IN ('open', 'done', 'snoozed')
     ORDER BY created_at ASC, rowid ASC`,
  ).all()
  const seen = new Set<string>()
  const records: TodoRecord[] = []
  for (const row of rows) {
    const todo = rowToTodoRecord(row)
    if (seen.has(todo.id)) throw new Error('Invalid todo record')
    seen.add(todo.id)
    records.push(todo)
  }
  return sortTodos(records)
}

function isBlockedByCausalWatermarkInTx(
  prepare: (sql: string) => StatementSync,
  text: string,
  normKey: string,
  utteranceStartedAt: number,
): boolean {
  const tombstones = prepare(
    `SELECT normalized_key, text, resolved_at
     FROM commitment_tombstones
     WHERE kind IN ('todo', 'promise', 'prospective') AND resolved_at >= ?`,
  ).all(utteranceStartedAt)
  for (const row of tombstones) {
    if (!isRecord(row) || typeof row['text'] !== 'string' || typeof row['normalized_key'] !== 'string') continue
    if (
      row['normalized_key'] === normKey
      || normalizeCommitmentKey(row['text']) === normKey
      || isNearDuplicateIntent(row['text'], text)
    ) return true
  }
  const resolvedRows = prepare(
    `SELECT normalized_key, text, resolved_at
     FROM commitments
     WHERE kind IN ('todo', 'promise', 'prospective')
       AND status IN ('done', 'cancelled', 'expired')
       AND resolved_at IS NOT NULL
       AND resolved_at >= ?`,
  ).all(utteranceStartedAt)
  for (const row of resolvedRows) {
    if (!isRecord(row) || typeof row['text'] !== 'string' || typeof row['normalized_key'] !== 'string') continue
    if (
      row['normalized_key'] === normKey
      || normalizeCommitmentKey(row['text']) === normKey
      || isNearDuplicateIntent(row['text'], text)
    ) return true
  }
  return false
}

/** Owns revision-checked persistence of personal to-dos inside `avenlo-core.sqlite` `commitments`. */
export class TodoStore {
  private readonly db: PetCoreDb
  private readonly ownsDb: boolean
  private readonly now: () => number
  private readonly listeners = new Set<() => void>()
  private readonly unsubscribeDomain: () => void
  private cached: TodoRecord[] = []

  constructor(
    targetPathOrDb: string | AvenloCoreDbPort | PetCoreDb,
    now: () => number = Date.now,
  ) {
    this.now = now
    this.ownsDb = !(targetPathOrDb instanceof PetCoreDb) && typeof targetPathOrDb === 'string'
    this.db = openPetCoreDb(targetPathOrDb)
    this.unsubscribeDomain = this.db.subscribeDomainChanged((event) => {
      if (event.domain === 'commitments') this.refreshCacheBestEffort()
    })
  }

  private refreshCacheBestEffort(): void {
    try {
      const next = this.db.withRead((_db, prepare) => readTodosInTx(prepare), [])
      this.cached = next.map(item => ({ ...item }))
    } catch (error: unknown) {
      reportPetUnexpectedFallback('todo-store-cache-sync', error)
    }
  }

  private emitLocalListeners(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error: unknown) {
        reportPetUnexpectedFallback('todo-store-listener', error)
      }
    }
  }

  /**
   * 订阅个人待办持久化变更；仅在真实写入成功后通知。
   * @param listener 变更回调。
   * @returns 取消订阅函数。
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Warm the in-memory upcoming-todo cache without blocking synchronous whisper assembly.
   * @param signal - Optional cancellation signal.
   * @returns Current sorted to-do records.
   */
  refreshCache(signal?: AbortSignal): Promise<readonly TodoRecord[]> {
    return this.list(signal)
  }

  /**
   * Read up to `limit` unfinished personal to-dos ordered by earliest due date from the in-memory cache.
   * @param limit - Maximum number of entries to return.
   * @returns Bounded `{ text, dueAt }` summaries safe for ephemeral whisper context.
   */
  cachedUpcoming(limit = 2): { id: string; text: string; dueAt: number | null }[] {
    return this.cached
      .filter(item => !item.done)
      .sort((a, b) => {
        if (a.dueAt !== null && b.dueAt !== null) return a.dueAt - b.dueAt
        if (a.dueAt !== null) return -1
        if (b.dueAt !== null) return 1
        return a.updatedAt - b.updatedAt
      })
      .slice(0, Math.max(0, limit))
      .map((item) => {
        const clean = stripAsciiControls(item.text).trim()
        const points = Array.from(clean)
        return { id: item.id, text: points.length > 48 ? `${points.slice(0, 48).join('')}…` : clean, dueAt: item.dueAt }
      })
      .filter(item => item.text.length > 0)
  }

  /**
   * Read the current personal to-do records without creating the database file when absent.
   * @param signal - Optional cancellation signal.
   * @returns Sorted copies of the confirmed records.
   */
  list(signal?: AbortSignal): Promise<TodoRecord[]> {
    try {
      signal?.throwIfAborted()
      const records = this.db.withRead((_db, prepare) => readTodosInTx(prepare), [])
      this.cached = records.map(item => ({ ...item }))
      return Promise.resolve(records.map(item => ({ ...item })))
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Validate and persist a new personal to-do inside `commitments` (`kind = 'todo'`).
   * When `utteranceStartedAt` is provided and matches a `commitment_tombstones` or resolved commitment
   * (`resolved_at >= utteranceStartedAt`), blocks zombie resurrection and returns `null`.
   */
  create(
    input: { readonly text: string; readonly dueAt: number | null; readonly source?: string },
    signal?: AbortSignal,
  ): Promise<TodoRecord>
  create(input: CreateTodoInput, signal?: AbortSignal): Promise<TodoRecord | null>
  create(input: CreateTodoInput, signal?: AbortSignal): Promise<TodoRecord | null> {
    const text = normalizeTodoText(input.text), due = normalizeTodoDueAt(input.dueAt)
    if (!text || !due.ok) throw new Error('Invalid todo input')
    const utteranceStartedAt = input.utteranceStartedAt !== undefined && Number.isFinite(input.utteranceStartedAt)
      ? Math.trunc(input.utteranceStartedAt)
      : undefined
    const source = input.source?.trim() || 'pet-todo'
    try {
      signal?.throwIfAborted()
      const txOutcome = this.db.withImmediateTx((_db, prepare) => {
        signal?.throwIfAborted()
        // Validate existing rows fail-closed before mutating.
        const existing = readTodosInTx(prepare)
        const normKey = normalizeCommitmentKey(text)
        if (utteranceStartedAt !== undefined && isBlockedByCausalWatermarkInTx(prepare, text, normKey, utteranceStartedAt)) {
          return { created: null as TodoRecord | null, nextCached: existing.map(item => ({ ...item })) }
        }
        const at = this.now()
        const todo: TodoRecord = {
          id: `todo-${randomUUID()}`,
          text,
          dueAt: due.value,
          done: false,
          createdAt: at,
          updatedAt: at,
          completedAt: null,
          lastRemindedAt: null,
        }
        prepare(
          `INSERT INTO commitments (
             id, kind, status, text, normalized_key, source, session_id, workspace_id,
             due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
           ) VALUES (?, 'todo', 'open', ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, NULL, ?, '{}')`,
        ).run(todo.id, todo.text, normKey, source, todo.dueAt, todo.createdAt, todo.updatedAt, utteranceStartedAt ?? null)
        return {
          created: { ...todo },
          nextCached: sortTodos([...existing, todo]).map(item => ({ ...item })),
        }
      })
      this.cached = txOutcome.nextCached
      if (txOutcome.created !== null) {
        this.db.notifyDomainChanged('commitments', { kind: 'todo', action: 'create', id: txOutcome.created.id })
        this.emitLocalListeners()
      }
      return Promise.resolve(txOutcome.created)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Apply an edit only if the stored modification timestamp still matches.
   * Completing (`done: true`) atomically sets `resolved_at` and writes a `commitment_tombstones` row.
   */
  update(id: string, patch: TodoPatch, expectedUpdatedAt: number, signal?: AbortSignal): Promise<TodoRecord | null> {
    const text = patch.text === undefined ? undefined : normalizeTodoText(patch.text)
    const due = patch.dueAt === undefined ? undefined : normalizeTodoDueAt(patch.dueAt)
    if (!Number.isFinite(expectedUpdatedAt)) throw new Error('Invalid todo version')
    if (text === null || (due && !due.ok) || (patch.done !== undefined && typeof patch.done !== 'boolean')) {
      throw new Error('Invalid todo patch')
    }
    try {
      signal?.throwIfAborted()
      const txOutcome = this.db.withImmediateTx((_db, prepare) => {
        signal?.throwIfAborted()
        const existing = readTodosInTx(prepare)
        const previous = existing.find(item => item.id === id)
        if (previous?.updatedAt !== expectedUpdatedAt) throw new Error('待办已变化，请刷新后重试')
        const at = this.now()
        const revision = Math.max(at, previous.updatedAt + 1)
        if (!Number.isFinite(revision) || revision <= previous.updatedAt) throw new Error('Invalid todo update timestamp')
        const next: TodoRecord = { ...previous, updatedAt: revision }
        if (text !== undefined) next.text = text
        if (due?.ok && due.value !== previous.dueAt) {
          next.dueAt = due.value
          next.lastRemindedAt = null
        }
        if (patch.done !== undefined && patch.done !== previous.done) {
          next.done = patch.done
          next.completedAt = patch.done ? at : null
          if (!patch.done) next.lastRemindedAt = null
        }
        const nextStatus = next.done ? 'done' : 'open'
        const resolvedAt = next.done ? (next.completedAt ?? at) : null
        const normKey = normalizeCommitmentKey(next.text)
        prepare(
          `UPDATE commitments
           SET text = ?, normalized_key = ?, due_at = ?, status = ?, last_reminded_at = ?, updated_at = ?, resolved_at = ?
           WHERE id = ? AND kind = 'todo'`,
        ).run(next.text, normKey, next.dueAt, nextStatus, next.lastRemindedAt, next.updatedAt, resolvedAt, id)
        if (next.done && !previous.done) {
          prepare(
            `INSERT INTO commitment_tombstones (
               id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
             ) VALUES (?, ?, 'todo', ?, ?, ?, 'done', 'pet-todo')`,
          ).run(`ct-${randomUUID()}`, id, normKey, next.text, resolvedAt ?? at)
        }
        return {
          updated: { ...next },
          nextCached: sortTodos(existing.map(item => (item.id === id ? next : item))).map(item => ({ ...item })),
        }
      })
      this.cached = txOutcome.nextCached
      this.db.notifyDomainChanged('commitments', { kind: 'todo', action: 'update', id })
      this.emitLocalListeners()
      return Promise.resolve(txOutcome.updated)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Remove the to-do only under its current modification timestamp, atomically writing a tombstone.
   */
  remove(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number> {
    if (!Number.isFinite(expectedUpdatedAt)) throw new Error('Invalid todo version')
    try {
      signal?.throwIfAborted()
      const txOutcome = this.db.withImmediateTx((_db, prepare) => {
        signal?.throwIfAborted()
        const existing = readTodosInTx(prepare)
        const target = existing.find(item => item.id === id)
        if (target?.updatedAt !== expectedUpdatedAt) throw new Error('待办已变化，请刷新后重试')
        const resolvedAt = this.now()
        prepare("DELETE FROM commitments WHERE id = ? AND kind = 'todo'").run(id)
        prepare(
          `INSERT INTO commitment_tombstones (
             id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
           ) VALUES (?, ?, 'todo', ?, ?, ?, 'removed', 'pet-todo')`,
        ).run(`ct-${randomUUID()}`, id, normalizeCommitmentKey(target.text), target.text, resolvedAt)
        return {
          removed: 1,
          nextCached: sortTodos(existing.filter(item => item.id !== id)).map(item => ({ ...item })),
        }
      })
      this.cached = txOutcome.nextCached
      this.db.notifyDomainChanged('commitments', { kind: 'todo', action: 'remove', id })
      this.emitLocalListeners()
      return Promise.resolve(txOutcome.removed)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * 展示确认后在事务内检查原版本；不匹配时保留当前状态。
   */
  markReminded(
    id: string, expectedUpdatedAt: number, expectedLastRemindedAt: number | null,
    at: number, signal?: AbortSignal, expiresAt?: number,
  ): Promise<boolean> {
    if (!Number.isFinite(at)) throw new Error('Invalid reminder timestamp')
    try {
      signal?.throwIfAborted()
      const txOutcome = this.db.withImmediateTx((_db, prepare) => {
        signal?.throwIfAborted()
        const existing = readTodosInTx(prepare)
        const todo = existing.find(item => item.id === id)
        if (todo === undefined) return { changed: false as const }
        const commitTime = this.now()
        if (expiresAt !== undefined && (!Number.isFinite(commitTime) || at >= expiresAt || commitTime >= expiresAt)) {
          return { changed: false as const }
        }
        if (todo.done || todo.dueAt === null || todo.updatedAt !== expectedUpdatedAt
          || todo.lastRemindedAt !== expectedLastRemindedAt || (todo.lastRemindedAt !== null && at <= todo.lastRemindedAt)) {
          return { changed: false as const }
        }
        prepare("UPDATE commitments SET last_reminded_at = ? WHERE id = ? AND kind = 'todo'").run(at, id)
        return {
          changed: true as const,
          nextCached: sortTodos(existing.map(item => (item.id === id ? { ...item, lastRemindedAt: at } : item)))
            .map(item => ({ ...item })),
        }
      })
      if (txOutcome.changed) {
        this.cached = txOutcome.nextCached
        this.db.notifyDomainChanged('commitments', { kind: 'todo', action: 'reminded', id })
        this.emitLocalListeners()
      }
      return Promise.resolve(txOutcome.changed)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** 退订跨领域事件并在独立打开数据库时关闭连接池句柄。 */
  dispose(): void {
    this.unsubscribeDomain()
    this.listeners.clear()
    if (this.ownsDb) this.db.close()
  }
}
