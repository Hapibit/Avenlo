/** 个人待办共享领域服务：优先委托 `avenloPetTodos`，缺省时直连单一权威 `avenlo-core.sqlite` `commitments` (`kind = 'todo'`)。 */
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { CompanionCoreDb } from './core-db-client.ts'
import {
  readCoreDbPort,
  readPetTodoService,
  type AvenloCoreDbPort,
  type OptionalServiceReader,
  type PetTodoServicePort,
} from './service-contracts.ts'
import { isRecord } from './shared.ts'
import { normalizeCommitmentKey } from './voice-commitment.ts'

const MAX_TODO_DUE_AT_MS = 8_640_000_000_000_000

/** 跨桌宠与搭子页面共享的规范个人待办记录。 */
export interface PersonalTodoRecord {
  readonly id: string
  readonly text: string
  readonly dueAt: number | null
  readonly done: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

/** 个人待办局部更新载荷。 */
export interface PersonalTodoPatch {
  readonly text?: string
  readonly dueAt?: number | null
  readonly done?: boolean
}

/** 个人待办新建载荷。 */
export interface PersonalTodoCreateInput {
  readonly text: string
  readonly dueAt?: number | null
}

/** 校验并规整待办到期时间戳（`null` 或合法 Unix 毫秒时间戳）。 */
export function validateTodoDueAt(dueAt: unknown): number | null {
  if (dueAt === null) return null
  if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) {
    throw new ToolArgsError(['companion todo: due_at 必须为有效 Unix 毫秒时间戳'])
  }
  const trunc = Math.trunc(dueAt)
  if (Math.abs(trunc) > MAX_TODO_DUE_AT_MS) {
    throw new ToolArgsError(['companion todo: due_at 超出有效时间戳范围（±8640000000000000 ms）'])
  }
  return trunc
}

function validateTodoText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ToolArgsError(['companion todo: 待办正文必须为字符串'])
  }
  const text = raw.trim()
  if (text.length === 0 || Array.from(text).length > 200) {
    throw new ToolArgsError(['companion todo: 待办正文不能为空且最多 200 字'])
  }
  return text
}

function validateTodoId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ToolArgsError(['companion todo: 待办身份无效'])
  }
  return raw.trim()
}

function validateExpectedUpdatedAt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new ToolArgsError(['companion todo: expectedUpdatedAt 必须为非负安全整数'])
  }
  return raw
}

function sortPersonalTodos(items: readonly PersonalTodoRecord[]): PersonalTodoRecord[] {
  return [...items].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    if (!a.done) {
      const aDue = a.dueAt ?? Number.MAX_SAFE_INTEGER
      const bDue = b.dueAt ?? Number.MAX_SAFE_INTEGER
      if (aDue !== bDue) return aDue - bDue
    }
    return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  })
}

function normalizeTodoRecord(raw: unknown): PersonalTodoRecord {
  if (!isRecord(raw)) throw new Error('companion todo: invalid todo record')
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  const text = typeof raw['text'] === 'string' ? raw['text'] : ''
  const rawDue = raw['dueAt']
  const dueAt = typeof rawDue === 'number' && Number.isFinite(rawDue) ? rawDue : null
  const done = raw['done'] === true
  const createdAt = typeof raw['createdAt'] === 'number' && Number.isFinite(raw['createdAt']) ? raw['createdAt'] : 0
  const updatedAt = typeof raw['updatedAt'] === 'number' && Number.isFinite(raw['updatedAt']) ? raw['updatedAt'] : createdAt
  if (id.length === 0) throw new Error('companion todo: invalid todo record id')
  return { id, text, dueAt, done, createdAt, updatedAt }
}

function mapCommitmentRow(row: Record<string, unknown>): PersonalTodoRecord {
  return {
    id: typeof row['id'] === 'string' ? row['id'] : '',
    text: typeof row['text'] === 'string' ? row['text'] : '',
    dueAt: typeof row['due_at'] === 'number' ? row['due_at'] : null,
    done: row['status'] === 'done',
    createdAt: typeof row['created_at'] === 'number' ? row['created_at'] : 0,
    updatedAt: typeof row['updated_at'] === 'number' ? row['updated_at'] : 0,
  }
}

/**
 * 构建直连 `avenlo-core.sqlite` `commitments` (`kind = 'todo'`) 的个人待办适配器，
 * 供 `avenlo_companion_todo` 工具与 `CompanionUiRemote` 在无桌宠服务时共享单一真相源。
 */
export function createCoreDbTodoAdapter(
  db: AvenloCoreDbPort,
  source = 'companion-todo-tool',
): PetTodoServicePort {
  return {
    list(signal) {
      signal?.throwIfAborted()
      const rows = db.withRead((_db, prepare) => (
        prepare(
          `SELECT id, text, due_at, status, created_at, updated_at
           FROM commitments WHERE kind = 'todo' AND status IN ('open', 'done', 'snoozed')
           ORDER BY created_at ASC, rowid ASC`,
        ).all()
      ), [])
      return Promise.resolve(sortPersonalTodos(rows.filter(isRecord).map(mapCommitmentRow)))
    },
    create(input, signal) {
      try {
        signal?.throwIfAborted()
        const text = validateTodoText(input.text)
        const dueAt = validateTodoDueAt(input.dueAt)
        const now = Date.now()
        const id = `todo-${randomUUID()}`
        db.withImmediateTx((_db, prepare) => {
          prepare(
            `INSERT INTO commitments (
               id, kind, status, text, normalized_key, source, session_id, workspace_id,
               due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
             ) VALUES (?, 'todo', 'open', ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, NULL, NULL, '{}')`,
          ).run(id, text, normalizeCommitmentKey(text), source, dueAt, now, now)
        })
        db.notifyDomainChanged('commitments', { kind: 'todo', action: 'create', id })
        return Promise.resolve({ id, text, dueAt, done: false, createdAt: now, updatedAt: now })
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
    update(id, patch, expectedUpdatedAt, signal) {
      try {
        signal?.throwIfAborted()
        const validId = validateTodoId(id)
        const version = validateExpectedUpdatedAt(expectedUpdatedAt)
        const validatedPatchDueAt = patch.dueAt === undefined ? undefined : validateTodoDueAt(patch.dueAt)
        const updated = db.withImmediateTx((_db, prepare) => {
          const row = prepare(
            "SELECT id, text, due_at, status, created_at, updated_at FROM commitments WHERE id = ? AND kind = 'todo'",
          ).get(validId)
          if (!isRecord(row)) throw new Error('companion todo: unknown todo id')
          const current = mapCommitmentRow(row)
          if (current.updatedAt !== version) throw new Error('companion todo: version conflict')
          const nextText = patch.text === undefined ? current.text : validateTodoText(patch.text)
          const nextDueAt = validatedPatchDueAt === undefined ? current.dueAt : validatedPatchDueAt
          const nextDone = patch.done === undefined ? current.done : patch.done
          const clearReminder = nextDueAt !== current.dueAt || (current.done && !nextDone)
          const now = Math.max(Date.now(), current.updatedAt + 1)
          const nextStatus = nextDone ? 'done' : 'open'
          const resolvedAt = nextDone ? now : null
          prepare(
            `UPDATE commitments
             SET text = ?, normalized_key = ?, due_at = ?, status = ?, updated_at = ?, resolved_at = ?,
                 last_reminded_at = CASE WHEN ? = 1 THEN NULL ELSE last_reminded_at END
             WHERE id = ? AND kind = 'todo'`,
          ).run(nextText, normalizeCommitmentKey(nextText), nextDueAt, nextStatus, now, resolvedAt, clearReminder ? 1 : 0, validId)
          if (nextDone && !current.done) {
            prepare(
              `INSERT INTO commitment_tombstones (
                 id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
               ) VALUES (?, ?, 'todo', ?, ?, ?, 'done', ?)`,
            ).run(`ct-${randomUUID()}`, validId, normalizeCommitmentKey(nextText), nextText, now, source)
          }
          return { id: validId, text: nextText, dueAt: nextDueAt, done: nextDone, createdAt: current.createdAt, updatedAt: now }
        })
        db.notifyDomainChanged('commitments', { kind: 'todo', action: 'update', id: validId })
        return Promise.resolve(updated)
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
    remove(id, expectedUpdatedAt, signal) {
      try {
        signal?.throwIfAborted()
        const validId = validateTodoId(id)
        const version = validateExpectedUpdatedAt(expectedUpdatedAt)
        const removed = db.withImmediateTx((_db, prepare) => {
          const row = prepare(
            "SELECT id, text, updated_at FROM commitments WHERE id = ? AND kind = 'todo'",
          ).get(validId)
          if (!isRecord(row)) throw new Error('companion todo: unknown todo id')
          if (row['updated_at'] !== version) throw new Error('companion todo: version conflict')
          const text = typeof row['text'] === 'string' ? row['text'] : ''
          const now = Date.now()
          prepare("DELETE FROM commitments WHERE id = ? AND kind = 'todo'").run(validId)
          prepare(
            `INSERT INTO commitment_tombstones (
               id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
             ) VALUES (?, ?, 'todo', ?, ?, ?, 'removed', ?)`,
          ).run(`ct-${randomUUID()}`, validId, normalizeCommitmentKey(text), text, now, source)
          return 1
        })
        db.notifyDomainChanged('commitments', { kind: 'todo', action: 'remove', id: validId })
        return Promise.resolve(removed)
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
  }
}

/** 解析当前可用的个人待办服务（优先 `avenloPetTodos`，否则回退到 `avenlo-core.sqlite` 适配器）。 */
export function resolvePersonalTodoService(
  ctx: OptionalServiceReader | undefined,
  coreDb?: CompanionCoreDb | AvenloCoreDbPort,
  source = 'companion-todo-tool',
): PetTodoServicePort | undefined {
  const petTodos = readPetTodoService(ctx)
  if (petTodos !== undefined) return petTodos
  const fallbackDb = coreDb ?? readCoreDbPort(ctx)
  return fallbackDb !== undefined ? createCoreDbTodoAdapter(fallbackDb, source) : undefined
}

function requireTodoService(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
): PetTodoServicePort {
  const service = resolvePersonalTodoService(ctx, coreDb, 'companion-ui')
  if (service === undefined) throw new Error('companion todo: personal todo store unavailable')
  return service
}

/** 读取全部个人待办（规范化并排序）。 */
export async function listPersonalTodosOp(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
  signal: AbortSignal,
): Promise<PersonalTodoRecord[]> {
  const rawList = await requireTodoService(ctx, coreDb).list(signal)
  return sortPersonalTodos(rawList.map(normalizeTodoRecord))
}

/** 新增一条个人待办。 */
export async function addPersonalTodoOp(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
  input: PersonalTodoCreateInput,
  signal: AbortSignal,
): Promise<PersonalTodoRecord> {
  if (!isRecord(input)) throw new ToolArgsError(['companion todo: 无效的待办输入'])
  const text = validateTodoText(input.text)
  const dueAt = validateTodoDueAt(input.dueAt ?? null)
  const created = await requireTodoService(ctx, coreDb).create({ text, dueAt }, signal)
  return normalizeTodoRecord(created)
}

/** 按乐观锁版本局部更新个人待办。 */
export async function updatePersonalTodoOp(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
  id: string,
  patch: PersonalTodoPatch,
  expectedUpdatedAt: number,
  signal: AbortSignal,
): Promise<PersonalTodoRecord> {
  const validId = validateTodoId(id)
  const version = validateExpectedUpdatedAt(expectedUpdatedAt)
  if (!isRecord(patch)) throw new ToolArgsError(['companion todo: 无效的更新载荷'])
  const normalizedPatch: { text?: string; dueAt?: number | null; done?: boolean } = {}
  if (patch.text !== undefined) normalizedPatch.text = validateTodoText(patch.text)
  if (patch.dueAt !== undefined) normalizedPatch.dueAt = validateTodoDueAt(patch.dueAt)
  if (patch.done !== undefined) {
    if (typeof patch.done !== 'boolean') throw new ToolArgsError(['companion todo: done 必须为布尔值'])
    normalizedPatch.done = patch.done
  }
  if (Object.keys(normalizedPatch).length === 0) {
    throw new ToolArgsError(['companion todo: 更新操作至少需要一个字段'])
  }
  const updated = await requireTodoService(ctx, coreDb).update(validId, normalizedPatch, version, signal)
  if (updated === null || updated === undefined) {
    throw new Error('companion todo: unknown todo id or version conflict')
  }
  return normalizeTodoRecord(updated)
}

/** 按乐观锁版本切换待办完成状态。 */
export function togglePersonalTodoOp(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
  id: string,
  done: boolean,
  expectedUpdatedAt: number,
  signal: AbortSignal,
): Promise<PersonalTodoRecord> {
  if (typeof done !== 'boolean') {
    return Promise.reject(new ToolArgsError(['companion todo: done 必须为布尔值']))
  }
  return updatePersonalTodoOp(ctx, coreDb, id, { done }, expectedUpdatedAt, signal)
}

/** 按乐观锁版本删除个人待办并记录墓碑。 */
export async function removePersonalTodoOp(
  ctx: OptionalServiceReader,
  coreDb: CompanionCoreDb | AvenloCoreDbPort,
  id: string,
  expectedUpdatedAt: number,
  signal: AbortSignal,
): Promise<number> {
  const validId = validateTodoId(id)
  const version = validateExpectedUpdatedAt(expectedUpdatedAt)
  const removed = await requireTodoService(ctx, coreDb).remove(validId, version, signal)
  if (removed <= 0) {
    throw new Error('companion todo: unknown todo id or version conflict')
  }
  return removed
}
