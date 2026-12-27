/** 搭子通过桌宠 `avenloPetTodos` 或共享 `personal-todo-service.ts` SQLite 适配器管理真实个人待办。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { CompanionCoreDb } from './core-db-client.ts'
import { resolvePersonalTodoService } from './personal-todo-service.ts'
import { isPetTodoServicePort, type AvenloCoreDbPort } from './service-contracts.ts'
import { assertNotInPlanMode, DUE_AT_FORMAT_EXAMPLE, getOptionalService, isLiveRootAgent, isRecord, parseDueAtMs } from './shared.ts'
import { renderCompanionTodoOutput } from './tool-render.ts'

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (args: { action?: string }, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionTodoOutput(args, value.result) }],
} as const

/**
 * Register the shared personal to-do tool synchronously for one root Agent.
 * Resolves live `avenloPetTodos` at execute time when mounted, falling back directly to
 * `avenlo-core.sqlite` `commitments` (`kind = 'todo'`) so Turn-1 KV-Cache tool prefixes stay stable.
 */
export function registerPersonalTodoTool(
  owner: Context,
  agent: Agent,
  lifetime: AbortSignal,
  coreDb?: CompanionCoreDb | AvenloCoreDbPort,
  getPetTodos: () => unknown = () => getOptionalService(owner, 'avenloPetTodos'),
): () => void {
  const tool = defineTool({
    name: 'avenlo_companion_todo',
    description: '用于用户日常生活待办与到点弹窗提醒（与桌宠、搭子页面共享的真实个人待办）；当前多步编程任务清单用 todo_write，后台定时自动唤醒 Agent 用 schedule_create，口头约定用 avenlo_companion_life(promise)，长期偏好用 avenlo_memory_remember。update 和 remove 需先 list 取得 id 和 updatedAt（传入 expected_updated_at）；版本冲突时先重新 list。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'update', 'remove'] },
      id: { type: 'string', description: 'update 和 remove 的待办身份。' },
      expected_updated_at: { type: 'number', description: 'update 和 remove 必填，取此前 list 返回的该行 updatedAt（Unix 毫秒）。' },
      text: { type: 'string', description: 'add 必填，update 可修改正文，最多 200 个 Unicode 码点。' },
      due_at: {
        type: 'string',
        examples: ['2026-12-25T23:00:00+08:00'],
        description: `到期时刻：${DUE_AT_FORMAT_EXAMPLE}（字符串亦支持纯数字 Unix 毫秒如 "1763114400000"）。`,
      },
      clear_due: { type: 'boolean', description: 'update 时清除期限。' },
      done: { type: 'boolean', description: 'update 时设置完成状态。' },
    }, output,
    isConcurrencySafe: args => args.action === 'list',
    timeoutMs: 15_000,
    async execute(rawArgs, exec) {
      const signal = AbortSignal.any([lifetime, exec.signal]); signal.throwIfAborted()
      if (exec.agent !== agent || !isLiveRootAgent(owner, agent)) {
        throw new Error('companion todo: live root agent required')
      }
      if (rawArgs.action !== 'list') {
        assertNotInPlanMode(owner, agent, 'todo')
      }
      const livePetTodos = getPetTodos()
      const todos = isPetTodoServicePort(livePetTodos)
        ? livePetTodos
        : resolvePersonalTodoService(owner, coreDb, 'companion-todo-tool')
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
      const readDueAtAlias = (primary: number | string | undefined, aliasKey: string, label: string): number | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        const candidate: unknown = primary !== undefined ? primary : (hasAlias ? rawRecord[aliasKey] : undefined)
        if (candidate === undefined) return undefined
        const normalized = typeof candidate === 'string' && /^\d{1,16}$/u.test(candidate.trim())
          ? Number(candidate.trim())
          : candidate
        const parsed = parseDueAtMs(normalized)
        if (parsed === null) throw new ToolArgsError([`companion todo: ${label} 必须为${DUE_AT_FORMAT_EXAMPLE}`])
        return parsed
      }
      const readNumberAlias = (primary: number | undefined, aliasKey: string, label: string): number | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        if (primary !== undefined) return primary
        if (!hasAlias) return undefined
        const candidate = rawRecord[aliasKey]
        if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
        throw new ToolArgsError([`companion todo: ${label} 必须为 Unix 毫秒时间戳（如 1763114400000）`])
      }
      const readBoolAlias = (primary: boolean | undefined, aliasKey: string, label: string): boolean | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        if (primary !== undefined) return primary
        if (!hasAlias) return undefined
        const candidate = rawRecord[aliasKey]
        if (typeof candidate === 'boolean') return candidate
        throw new ToolArgsError([`companion todo: ${label} 必须为布尔值（true / false）`])
      }
      const args = {
        action: rawArgs.action,
        id: rawArgs.id,
        text: rawArgs.text,
        done: rawArgs.done,
        due_at: readDueAtAlias(rawArgs.due_at, 'dueAt', 'due_at'),
        expected_updated_at: readNumberAlias(rawArgs.expected_updated_at, 'expectedUpdatedAt', 'expected_updated_at'),
        clear_due: readBoolAlias(rawArgs.clear_due, 'clearDue', 'clear_due'),
      }
      if (args.action === 'list') {
        if (args.id !== undefined || args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined
          || args.done !== undefined || args.expected_updated_at !== undefined) {
          throw new ToolArgsError(['companion todo: action="list" 不接受额外参数（仅允许 { action: "list" }）'])
        }
        return { result: JSON.stringify(await todos.list(signal)) }
      }
      if (args.action === 'add') {
        if (args.text === undefined) {
          throw new ToolArgsError([`companion todo: action="add" 缺少必填字段 text（非空待办正文，<=200 字；可选 due_at：${DUE_AT_FORMAT_EXAMPLE}）`])
        }
        if (args.id !== undefined || args.clear_due !== undefined || args.done !== undefined || args.expected_updated_at !== undefined) {
          throw new ToolArgsError(['companion todo: action="add" 仅允许 text（必填）与 due_at（可选），不接受 id / done / clear_due / expected_updated_at'])
        }
        return { result: JSON.stringify(await todos.create({ text: args.text, dueAt: args.due_at ?? null }, signal)) }
      }
      if (typeof args.id !== 'string' || args.id === '') {
        throw new ToolArgsError([`companion todo: action="${args.action}" 缺少必填字段 id（请先调用 { action: "list" } 获取目标待办的 id 与 updatedAt）`])
      }
      const version = args.expected_updated_at
      if (version === undefined || !Number.isSafeInteger(version) || version < 0) {
        throw new ToolArgsError([`companion todo: action="${args.action}" 缺少合法的 expected_updated_at（请先调用 { action: "list" } 取得该行 updatedAt，例如 1763114400000）`])
      }
      if (args.due_at !== undefined && args.clear_due === true) {
        throw new ToolArgsError(['companion todo: action="update" 中 due_at 与 clear_due=true 互斥，请仅提供其一'])
      }
      if (args.action === 'update') {
        if (args.text === undefined && args.due_at === undefined && args.clear_due !== true && args.done === undefined) {
          throw new ToolArgsError(['companion todo: action="update" 至少需要提供一个修改字段（允许：text / due_at / clear_due=true / done），例如 { action: "update", id, expected_updated_at, done: true }'])
        }
        const patch: { text?: string; dueAt?: number | null; done?: boolean } = {}
        if (args.text !== undefined) patch.text = args.text
        if (args.clear_due === true) patch.dueAt = null
        else if (args.due_at !== undefined) patch.dueAt = args.due_at
        if (args.done !== undefined) patch.done = args.done
        return { result: JSON.stringify(await todos.update(args.id, patch, version, signal)) }
      }
      if (args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined || args.done !== undefined) {
        throw new ToolArgsError(['companion todo: action="remove" 仅允许 id 与 expected_updated_at（请先调用 { action: "list" } 获取），不接受 text / due_at / clear_due / done'])
      }
      return { result: JSON.stringify({ removed: await todos.remove(args.id, version, signal) }) }
    },
  })
  const coerceDueAt = (rawArgs: unknown): unknown => {
    if (!isRecord(rawArgs) || typeof rawArgs['due_at'] !== 'number') return rawArgs
    const value = rawArgs['due_at']
    const coerced = Number.isFinite(value) && value >= 0 && Number.isFinite(new Date(value).getTime())
      ? new Date(Math.trunc(value)).toISOString()
      : String(value)
    return { ...rawArgs, due_at: coerced }
  }
  return owner.tools.register({
    ...tool,
    execute: (rawArgs, exec) => tool.execute(coerceDueAt(rawArgs), exec),
  })
}
