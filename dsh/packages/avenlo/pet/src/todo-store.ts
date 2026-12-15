import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { normalizeTodoDueAt, normalizeTodoText, parseTodoRecord, sortTodos, type TodoRecord } from './todo-types.ts'

/** Editable fields accepted when updating a persisted to-do. */
export interface TodoPatch { text?: string; dueAt?: number | null; done?: boolean }
interface TodoFileStamp {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

function sameTodoStamp(a: TodoFileStamp | undefined, b: TodoFileStamp | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

/** Owns revision-checked persistence of personal to-dos. */
export class TodoStore {
  private readonly listeners = new Set<() => void>()
  private cached: TodoRecord[] = []
  private cachedStamp: TodoFileStamp | undefined
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}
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
    return this.transact(list => ({ result: sortTodos(list.map(item => ({ ...item }))), changed: false }), signal)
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
        let clean = ''
        for (const ch of item.text) {
          const code = ch.codePointAt(0) ?? 0
          clean += code <= 0x1f || code === 0x7f ? ' ' : ch
        }
        clean = clean.trim()
        const points = Array.from(clean)
        return { id: item.id, text: points.length > 48 ? `${points.slice(0, 48).join('')}…` : clean, dueAt: item.dueAt }
      })
      .filter(item => item.text.length > 0)
  }

  private async read(): Promise<TodoRecord[]> {
    let data: string
    try { data = await readFile(this.file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const root: unknown = JSON.parse(data)
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('Invalid todo file')
    const obj = root as Record<string, unknown>
    if (Object.keys(obj).some(key => key !== 'version' && key !== 'todos') || obj.version !== 1 || !Array.isArray(obj.todos)) throw new Error('Invalid todo file version or list')
    const seen = new Set<string>()
    return obj.todos.map((entry: unknown) => {
      const todo = parseTodoRecord(entry)
      const raw = entry as Record<string, unknown>
      if (!todo || Object.keys(raw).some(key => !['id', 'text', 'dueAt', 'done', 'createdAt', 'updatedAt', 'completedAt', 'lastRemindedAt'].includes(key)) || raw.text !== todo.text || raw.dueAt !== todo.dueAt || raw.completedAt !== todo.completedAt || raw.lastRemindedAt !== todo.lastRemindedAt || seen.has(todo.id) || typeof raw.done !== 'boolean' || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || (raw.completedAt !== null && (typeof raw.completedAt !== 'number' || !Number.isFinite(raw.completedAt))) || (raw.lastRemindedAt !== null && (typeof raw.lastRemindedAt !== 'number' || !Number.isFinite(raw.lastRemindedAt))) || !Object.hasOwn(raw, 'dueAt')) throw new Error('Invalid todo record')
      seen.add(todo.id)
      return todo
    })
  }
  private async readStamp(): Promise<TodoFileStamp | undefined> {
    try {
      const info = await stat(this.file, { bigint: true })
      return {
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async transact<T>(fn: (list: TodoRecord[]) => { result: T; changed: boolean }, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    return withFileLock(this.file, async () => {
      const list = await this.read()
      this.cached = sortTodos(list).map(item => ({ ...item }))
      const { result, changed } = fn(list)
      signal?.throwIfAborted()
      if (changed) {
        await writeFileAtomic(this.file, JSON.stringify({ version: 1, todos: list }, null, 2) + '\n', { mode: 0o600, dirMode: 0o700 })
        this.cached = sortTodos(list).map(item => ({ ...item }))
        this.cachedStamp = await this.readStamp()
        for (const listener of [...this.listeners]) {
          try { listener() } catch {}
        }
      } else {
        this.cachedStamp = await this.readStamp()
      }
      return result
    }, signal === undefined ? undefined : { signal })
  }
  /**
   * Read the current personal to-do records.
   * @param signal - Optional cancellation while acquiring the storage lock.
   * @returns Sorted copies of the confirmed records.
   */
  async list(signal?: AbortSignal): Promise<TodoRecord[]> {
    signal?.throwIfAborted()
    const liveStamp = await this.readStamp()
    if (liveStamp === undefined) {
      this.cachedStamp = undefined
      this.cached = []
      return []
    }
    if (sameTodoStamp(this.cachedStamp, liveStamp)) {
      return this.cached.map(item => ({ ...item }))
    }
    return this.transact(list => ({ result: sortTodos(list).map(item => ({ ...item })), changed: false }), signal)
  }
  /**
   * Validate and persist a new personal to-do.
   * @param input - Required text and optional due time represented by `null` when absent.
   * @param signal - Optional cancellation before the commit.
   * @returns The stored to-do with its generated identity and version.
   */
  create(input: { text: string; dueAt: number | null }, signal?: AbortSignal): Promise<TodoRecord> {
    const text = normalizeTodoText(input.text), due = normalizeTodoDueAt(input.dueAt)
    if (!text || !due.ok) throw new Error('Invalid todo input')
    return this.transact((list) => {
      const at = this.now()
      const todo: TodoRecord = { id: `todo-${randomUUID()}`, text, dueAt: due.value, done: false, createdAt: at, updatedAt: at, completedAt: null, lastRemindedAt: null }
      list.push(todo)
      return { result: { ...todo }, changed: true }
    }, signal)
  }
  /**
   * Apply an edit only if the stored modification timestamp still matches.
   * @param id - Identity of the to-do to edit.
   * @param patch - Changed fields supplied by the caller.
   * @param expectedUpdatedAt - Modification timestamp from the caller's last read.
   * @param signal - Optional cancellation before the commit.
   * @returns The updated record after a successful version check and write.
   */
  update(id: string, patch: TodoPatch, expectedUpdatedAt: number, signal?: AbortSignal): Promise<TodoRecord | null> {
    const text = patch.text === undefined ? undefined : normalizeTodoText(patch.text)
    const due = patch.dueAt === undefined ? undefined : normalizeTodoDueAt(patch.dueAt)
    if (!Number.isFinite(expectedUpdatedAt)) throw new Error('Invalid todo version')
    if (text === null || (due && !due.ok) || (patch.done !== undefined && typeof patch.done !== 'boolean')) throw new Error('Invalid todo patch')
    return this.transact((list) => {
      const index = list.findIndex(item => item.id === id)
      const previous = list[index]
      if (previous?.updatedAt !== expectedUpdatedAt) throw new Error('待办已变化，请刷新后重试')
      const at = this.now()
      const revision = Math.max(at, previous.updatedAt + 1)
      if (!Number.isFinite(revision) || revision <= previous.updatedAt) throw new Error('Invalid todo update timestamp')
      const next = { ...previous, updatedAt: revision }
      if (text !== undefined) next.text = text
      if (due?.ok && due.value !== previous.dueAt) { next.dueAt = due.value; next.lastRemindedAt = null }
      if (patch.done !== undefined && patch.done !== previous.done) {
        next.done = patch.done
        next.completedAt = patch.done ? at : null
        if (!patch.done) next.lastRemindedAt = null
      }
      list[index] = next
      return { result: { ...next }, changed: true }
    }, signal)
  }
  /**
   * Remove the to-do only under its current modification timestamp.
   * @param id - Identity of the to-do to remove.
   * @param expectedUpdatedAt - Modification timestamp from the caller's last read.
   * @param signal - Optional cancellation before the commit.
   * @returns The number of records removed after the version check.
   */
  remove(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number> {
    if (!Number.isFinite(expectedUpdatedAt)) throw new Error('Invalid todo version')
    return this.transact((list) => {
      const index = list.findIndex(item => item.id === id)
      if (list[index]?.updatedAt !== expectedUpdatedAt) throw new Error('待办已变化，请刷新后重试')
      list.splice(index, 1)
      return { result: 1, changed: true }
    }, signal)
  }
  /**
   * 展示确认后在文件锁内检查原版本；不匹配时保留当前状态。
   * @param id Identifier of the record addressed by the operation.
   * @param expectedUpdatedAt Modification timestamp last read from the to-do.
   * @param expectedLastRemindedAt Last reminder acknowledgement observed for the to-do.
   * @param at Time at which the event occurred, in epoch milliseconds.
   * @param signal Cancellation signal for the owning request or subscription.
   * @param expiresAt Epoch time after which the associated lease is invalid.
   * @returns Whether the matching to-do revision recorded the reminder acknowledgement.
   */
  markReminded(
    id: string, expectedUpdatedAt: number, expectedLastRemindedAt: number | null,
    at: number, signal?: AbortSignal, expiresAt?: number,
  ): Promise<boolean> {
    if (!Number.isFinite(at)) throw new Error('Invalid reminder timestamp')
    return this.transact((list) => {
      const index = list.findIndex(item => item.id === id)
      const todo = list[index]
      if (todo === undefined) return { result: false, changed: false }
      const commitTime = this.now()
      if (expiresAt !== undefined && (!Number.isFinite(commitTime) || commitTime < at || commitTime >= expiresAt)) {
        return { result: false, changed: false }
      }
      if (todo.done || todo.dueAt === null || todo.updatedAt !== expectedUpdatedAt
        || todo.lastRemindedAt !== expectedLastRemindedAt || (todo.lastRemindedAt !== null && at <= todo.lastRemindedAt)) {
        return { result: false, changed: false }
      }
      list[index] = { ...todo, lastRemindedAt: at }
      return { result: true, changed: true }
    }, signal)
  }

}
