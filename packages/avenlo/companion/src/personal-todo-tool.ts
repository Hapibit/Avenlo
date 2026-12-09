/** 搭子通过桌宠提供方操作同一份个人待办；不拥有第二份存储。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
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
    description: '管理用户与桌宠、搭子页面共享的个人待办。仅在用户明确要求时使用。update 和 remove 需要待办身份和此前 list 返回的 updatedAt；版本冲突时先重新 list。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'update', 'remove'] },
      id: { type: 'string', description: 'update 和 remove 的待办身份。' },
      expected_updated_at: { type: 'number', description: 'update 和 remove 必填，取此前 list 返回的该行 updatedAt（Unix 毫秒）。' },
      text: { type: 'string', description: 'add 必填，update 可修改正文，最多 200 个 Unicode 码点。' },
      due_at: { type: 'number', description: '到期时刻，Unix 毫秒。' },
      clear_due: { type: 'boolean', description: 'update 时清除期限。' },
      done: { type: 'boolean', description: 'update 时设置完成状态。' },
    }, output,
    planAccess: args => args.action === 'list' ? 'read' : undefined,
    isConcurrencySafe: args => args.action === 'list',
    timeoutMs: 15_000,
    async execute(args, exec) {
      const signal = AbortSignal.any([lifetime, exec.signal]); signal.throwIfAborted()
      const agents = owner.get('agents')
      if (exec.agent !== agent || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) throw new Error('companion todo: live root agent required')
      const getService = owner.get.bind(owner)
      const todos: unknown = Reflect.apply(getService, undefined, ['avenloPetTodos'])
      if (!isTodoAccess(todos)) throw new Error('NO_PROVIDER: 桌宠个人待办服务未启用')
      if (args.action === 'list') {
        if (args.id !== undefined || args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined
          || args.done !== undefined || args.expected_updated_at !== undefined) throw new Error('companion todo: invalid list arguments')
        return { result: JSON.stringify(await todos.list(signal)) }
      }
      if (args.action === 'add') {
        if (args.text === undefined || args.id !== undefined || args.clear_due !== undefined
          || args.done !== undefined || args.expected_updated_at !== undefined) throw new Error('companion todo: add needs text and accepts only due_at')
        return { result: JSON.stringify(await todos.create({ text: args.text, dueAt: args.due_at ?? null }, signal)) }
      }
      if (typeof args.id !== 'string' || args.id === '') throw new Error(`companion todo: ${args.action} needs id`)
      const version = args.expected_updated_at
      if (version === undefined || !Number.isSafeInteger(version) || version < 0) {
        throw new Error('companion todo: 请先读取待办，并传入该行的 expected_updated_at')
      }
      if (args.due_at !== undefined && args.clear_due !== undefined) throw new Error('companion todo: due_at and clear_due are mutually exclusive')
      if (args.action === 'update') {
        if (args.text === undefined && args.due_at === undefined && args.clear_due === undefined && args.done === undefined) throw new Error('companion todo: update needs at least one change')
        const patch: { text?: string; dueAt?: number | null; done?: boolean } = {}
        if (args.text !== undefined) patch.text = args.text
        if (args.clear_due === true) patch.dueAt = null
        else if (args.due_at !== undefined) patch.dueAt = args.due_at
        if (args.done !== undefined) patch.done = args.done
        return { result: JSON.stringify(await todos.update(args.id, patch, version, signal)) }
      }
      if (args.text !== undefined || args.due_at !== undefined || args.clear_due !== undefined || args.done !== undefined) {
        throw new Error('companion todo: remove accepts only id and expected_updated_at')
      }
      return { result: JSON.stringify({ removed: await todos.remove(args.id, version, signal) }) }
    },
  })
  const deferral = owner.get('avenloToolDeferral')
  return typeof deferral?.registerAgentTool === 'function'
    ? deferral.registerAgentTool(agent, tool, {
      category: 'companion',
      keywords: ['待办', '任务', '清单', 'todo', 'task', 'reminder'],
    })
    : owner.tools.register(tool)
}
