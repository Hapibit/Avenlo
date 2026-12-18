/** 搭子通过桌宠提供方操作同一份个人待办；不拥有第二份存储。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { registerAgentToolOrFallback } from './shared.ts'
import { renderCompanionTodoOutput } from './tool-render.ts'

interface TodoAccess {
  list(signal?: AbortSignal): Promise<unknown[]>
  create(input: { text: string; dueAt: number | null }, signal?: AbortSignal): Promise<unknown>
  update(
    id: string,
    patch: { text?: string; dueAt?: number | null; done?: boolean },
    expectedUpdatedAt: number,
    signal?: AbortSignal,
  ): Promise<unknown>
  remove(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number>
}

function isTodoAccess(value: unknown): value is TodoAccess {
  return typeof value === 'object' && value !== null
    && 'list' in value && typeof value.list === 'function'
    && 'create' in value && typeof value.create === 'function'
    && 'update' in value && typeof value.update === 'function'
    && 'remove' in value && typeof value.remove === 'function'
}

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (args: { action?: string }, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionTodoOutput(args, value.result) }],
} as const

/**
 * Register the shared personal to-do tool for one root Agent.
 * @param owner - Host context owning the optional shared to-do service.
 * @param agent - Root Agent allowed to call the tool.
 * @param lifetime - Plugin lifetime signal.
 * @returns Disposal callback for the tool registration.
 */
export function registerPersonalTodoTool(owner: Context, agent: Agent, lifetime: AbortSignal): () => void {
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
      if (exec.agent !== agent || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) throw new Error('companion todo: live root agent required')
      const getService = owner.get.bind(owner)
      const todos: unknown = Reflect.apply(getService, undefined, ['avenloPetTodos'])
      if (!isTodoAccess(todos)) throw new Error('NO_PROVIDER: 桌宠个人待办服务未启用')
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
        if (primary !== undefined && hasAlias) {
          throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        }
        if (primary !== undefined) return primary
        if (!hasAlias) return undefined
        const candidate = rawRecord[aliasKey]
        if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
        throw new ToolArgsError([`companion todo: ${label} 必须为 Unix 毫秒时间戳`])
      }
      const readBoolAlias = (primary: boolean | undefined, aliasKey: string, label: string): boolean | undefined => {
        const hasAlias = Object.hasOwn(rawRecord, aliasKey) && rawRecord[aliasKey] !== undefined
        if (primary !== undefined && hasAlias) {
          throw new ToolArgsError([`companion todo: 请勿同时传入 ${label} 与别名 ${aliasKey}`])
        }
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
