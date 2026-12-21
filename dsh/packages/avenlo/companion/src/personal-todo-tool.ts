/** 搭子通过桌宠 `avenloPetTodos` 或直接读写单一权威 `avenlo-core.sqlite` `commitments` (`kind = 'todo'`) 管理真实个人待办。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { CompanionCoreDb } from './core-db-client.ts'
import {
  readCoreDbPort,
  readPetTodoService,
  type AvenloCoreDbPort,
  type PetTodoServicePort,
} from './service-contracts.ts'
import { isRecord, registerAgentToolOrFallback } from './shared.ts'
import { renderCompanionTodoOutput } from './tool-render.ts'
import { normalizeCommitmentKey } from './voice-commitment.ts'

const MAX_TODO_DUE_AT_MS = 8_640_000_000_000_000

function validateTodoDueAt(dueAt: number | null): number | null {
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

interface CoreTodoRecord {
  readonly id: string
  readonly text: string
  readonly dueAt: number | null
  readonly done: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

function createCoreDbTodoAdapter(db: AvenloCoreDbPort): PetTodoServicePort {
  const mapRow = (row: Record<string, unknown>): CoreTodoRecord => ({
    id: typeof row['id'] === 'string' ? row['id'] : '',
    text: typeof row['text'] === 'string' ? row['text'] : '',
    dueAt: typeof row['due_at'] === 'number' ? row['due_at'] : null,
    done: row['status'] === 'done',
    createdAt: typeof row['created_at'] === 'number' ? row['created_at'] : 0,
    updatedAt: typeof row['updated_at'] === 'number' ? row['updated_at'] : 0,
  })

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
      return Promise.resolve(rows.filter(isRecord).map(mapRow))
    },
    create(input, signal) {
      try {
        signal?.throwIfAborted()
        const text = input.text.trim()
        if (text.length === 0 || Array.from(text).length > 200) {
          throw new ToolArgsError(['companion todo: 待办正文不能为空且最多 200 字'])
        }
        const dueAt = validateTodoDueAt(input.dueAt)
        const now = Date.now()
        const id = `todo-${randomUUID()}`
        db.withImmediateTx((_db, prepare) => {
          prepare(
            `INSERT INTO commitments (
               id, kind, status, text, normalized_key, source, session_id, workspace_id,
               due_at, snooze_until, last_reminded_at, created_at, updated_at, resolved_at, utterance_started_at, meta_json
             ) VALUES (?, 'todo', 'open', ?, ?, 'companion-todo-tool', NULL, NULL, ?, NULL, NULL, ?, ?, NULL, NULL, '{}')`,
          ).run(id, text, normalizeCommitmentKey(text), dueAt, now, now)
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
        const validatedPatchDueAt = patch.dueAt === undefined ? undefined : validateTodoDueAt(patch.dueAt)
        const updated = db.withImmediateTx((_db, prepare) => {
          const row = prepare(
            "SELECT id, text, due_at, status, created_at, updated_at FROM commitments WHERE id = ? AND kind = 'todo'",
          ).get(id)
          if (!isRecord(row)) throw new Error('companion todo: unknown todo id')
          const current = mapRow(row)
          if (current.updatedAt !== expectedUpdatedAt) throw new Error('companion todo: version conflict')
          const nextText = patch.text === undefined ? current.text : patch.text.trim()
          if (nextText.length === 0 || Array.from(nextText).length > 200) {
            throw new ToolArgsError(['companion todo: 待办正文不能为空且最多 200 字'])
          }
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
          ).run(nextText, normalizeCommitmentKey(nextText), nextDueAt, nextStatus, now, resolvedAt, clearReminder ? 1 : 0, id)
          if (nextDone && !current.done) {
            prepare(
              `INSERT INTO commitment_tombstones (
                 id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
               ) VALUES (?, ?, 'todo', ?, ?, ?, 'done', 'companion-todo-tool')`,
            ).run(`ct-${randomUUID()}`, id, normalizeCommitmentKey(nextText), nextText, now)
          }
          return { id, text: nextText, dueAt: nextDueAt, done: nextDone, createdAt: current.createdAt, updatedAt: now }
        })
        db.notifyDomainChanged('commitments', { kind: 'todo', action: 'update', id })
        return Promise.resolve(updated)
      } catch (error: unknown) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
    remove(id, expectedUpdatedAt, signal) {
      signal?.throwIfAborted()
      const removed = db.withImmediateTx((_db, prepare) => {
        const row = prepare(
          "SELECT id, text, updated_at FROM commitments WHERE id = ? AND kind = 'todo'",
        ).get(id)
        if (!isRecord(row)) throw new Error('companion todo: unknown todo id')
        if (row['updated_at'] !== expectedUpdatedAt) throw new Error('companion todo: version conflict')
        const text = typeof row['text'] === 'string' ? row['text'] : ''
        const now = Date.now()
        prepare("DELETE FROM commitments WHERE id = ? AND kind = 'todo'").run(id)
        prepare(
          `INSERT INTO commitment_tombstones (
             id, commitment_id, kind, normalized_key, text, resolved_at, reason, source
           ) VALUES (?, ?, 'todo', ?, ?, ?, 'removed', 'companion-todo-tool')`,
        ).run(`ct-${randomUUID()}`, id, normalizeCommitmentKey(text), text, now)
        return 1
      })
      db.notifyDomainChanged('commitments', { kind: 'todo', action: 'remove', id })
      return Promise.resolve(removed)
    },
  }
}

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (args: { action?: string }, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionTodoOutput(args, value.result) }],
} as const

/**
 * Register the shared personal to-do tool for one root Agent.
 * Uses typed `avenloPetTodos` when mounted, or falls back directly to `avenlo-core.sqlite` `commitments` (`kind = 'todo'`).
 */
export function registerPersonalTodoTool(
  owner: Context,
  agent: Agent,
  lifetime: AbortSignal,
  coreDb?: CompanionCoreDb | AvenloCoreDbPort,
): () => void {
  const tool = defineTool({
    name: 'avenlo_companion_todo',
    description: '管理用户与桌宠、搭子页面共享的真实个人待办（仅限用户明确要求的现实待办；搭子模拟约定用 avenlo_companion_life，长期偏好用 avenlo_memory_remember）。update 和 remove 需先 list 取得 id 和 updatedAt（传入 expected_updated_at）；版本冲突时先重新 list。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'update', 'remove'] },
      id: { type: 'string', description: 'update 和 remove 的待办身份。' },
      expected_updated_at: { type: 'number', description: 'update 和 remove 必填，取此前 list 返回的该行 updatedAt（Unix 毫秒）。' },
      text: { type: 'string', description: 'add 必填，update 可修改正文，最多 200 个 Unicode 码点。' },
      due_at: { type: 'number', examples: [1763114400000], description: '到期时刻，Unix 毫秒。' },
      clear_due: { type: 'boolean', description: 'update 时清除期限。' },
      done: { type: 'boolean', description: 'update 时设置完成状态。' },
    }, output,
    planAccess: args => args.action === 'list' ? 'read' : undefined,
    isConcurrencySafe: args => args.action === 'list',
    timeoutMs: 15_000,
    async execute(rawArgs, exec) {
      const signal = AbortSignal.any([lifetime, exec.signal]); signal.throwIfAborted()
      const agents = owner.get('agents')
      if (exec.agent !== agent || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) {
        throw new Error('companion todo: live root agent required')
      }
      const petTodos = readPetTodoService(owner)
      const fallbackDb = coreDb ?? readCoreDbPort(owner)
      const todos = petTodos ?? (fallbackDb !== undefined ? createCoreDbTodoAdapter(fallbackDb) : undefined)
      if (todos === undefined) throw new Error('NO_PROVIDER: 桌宠个人待办服务未启用')
      const rawRecord: Record<string, unknown> = { ...rawArgs }
      const allowedTopKeys = new Set([
        'action', 'id', 'text', 'done',
        'due_at', 'dueAt', 'expected_updated_at', 'expectedUpdatedAt', 'clear_due', 'clearDue',
      ])
      const unknownKeys = Object.keys(rawRecord).filter(key => rawRecord[key] !== undefined && !allowedTopKeys.has(key))
      if (unknownKeys.length > 0) {
        throw new ToolArgsError([`companion todo: 不支持的参数字段 ${unknownKeys.join(', ')}`])
      }
      const readNumberAlias = (primary: number | undefined, aliasKey: string, label: string): number | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        if (primary !== undefined) return primary
        if (!hasAlias) return undefined
        const candidate = rawRecord[aliasKey]
        if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
        throw new ToolArgsError([`companion todo: ${label} 必须为 Unix 毫秒时间戳`])
      }
      const readBoolAlias = (primary: boolean | undefined, aliasKey: string, label: string): boolean | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        if (primary !== undefined) return primary
        if (!hasAlias) return undefined
        const candidate = rawRecord[aliasKey]
        if (typeof candidate === 'boolean') return candidate
        throw new ToolArgsError([`companion todo: ${label} 必须为布尔值`])
      }
      const args = {
        action: rawArgs.action,
        id: rawArgs.id,
        text: rawArgs.text,
        done: rawArgs.done,
        due_at: readNumberAlias(rawArgs.due_at, 'dueAt', 'due_at'),
        expected_updated_at: readNumberAlias(rawArgs.expected_updated_at, 'expectedUpdatedAt', 'expected_updated_at'),
        clear_due: readBoolAlias(rawArgs.clear_due, 'clearDue', 'clear_due'),
      }
      if (args.action === 'list') {
        if (args.id !== undefined || args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined
          || args.done !== undefined || args.expected_updated_at !== undefined) throw new ToolArgsError(['companion todo: invalid list arguments'])
        return { result: JSON.stringify(await todos.list(signal)) }
      }
      if (args.action === 'add') {
        if (args.text === undefined || args.id !== undefined || args.clear_due !== undefined
          || args.done !== undefined || args.expected_updated_at !== undefined) throw new ToolArgsError(['companion todo: add needs text and accepts only due_at'])
        return { result: JSON.stringify(await todos.create({ text: args.text, dueAt: args.due_at ?? null }, signal)) }
      }
      if (typeof args.id !== 'string' || args.id === '') throw new ToolArgsError([`companion todo: ${args.action} needs id`])
      const version = args.expected_updated_at
      if (version === undefined || !Number.isSafeInteger(version) || version < 0) {
        throw new ToolArgsError(['companion todo: 请先读取待办，并传入该行的 expected_updated_at'])
      }
      if (args.due_at !== undefined && args.clear_due === true) throw new ToolArgsError(['companion todo: due_at and clear_due are mutually exclusive'])
      if (args.action === 'update') {
        if (args.text === undefined && args.due_at === undefined && args.clear_due !== true && args.done === undefined) {
          throw new ToolArgsError(['companion todo: update needs at least one change'])
        }
        const patch: { text?: string; dueAt?: number | null; done?: boolean } = {}
        if (args.text !== undefined) patch.text = args.text
        if (args.clear_due === true) patch.dueAt = null
        else if (args.due_at !== undefined) patch.dueAt = args.due_at
        if (args.done !== undefined) patch.done = args.done
        return { result: JSON.stringify(await todos.update(args.id, patch, version, signal)) }
      }
      if (args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined || args.done !== undefined) {
        throw new ToolArgsError(['companion todo: remove accepts only id and expected_updated_at'])
      }
      return { result: JSON.stringify({ removed: await todos.remove(args.id, version, signal) }) }
    },
  })
  return registerAgentToolOrFallback(owner, agent, tool, ['待办', '任务', '清单', 'todo', 'task', 'reminder'])
}
