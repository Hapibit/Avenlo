/** 模型工具只操作所属 Session 的真实来源；批准结果由 Host 问答接收。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { memoryId } from './durable.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import type { MemoryCategory, MemorySource } from './types.ts'

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/** 原始来源绑定当前任务输入，不接受模型伪造 Session 身份。 */
function sourceOf(agent: Agent, detail: string, nature: MemorySource['nature']): MemorySource {
  const input = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')
  if (input === undefined) throw new Error('memory: 当前 Session 没有可追溯的任务输入。')
  return { sessionId: agent.session.id, seqs: [input.seq], detail, nature }
}

/** 在一个 Agent scope 注册工具，返回幂等的登记清理函数。 */
export function registerMemoryTools(agent: Agent, store: MemoryStore, host: MemoryHost, lifetime: AbortSignal): () => void {
  const control = (caller: Agent | undefined, signal: AbortSignal): AbortSignal => {
    if (caller !== agent || agent.ctx.get('agents')?.get(agent.id) !== agent) throw new Error('memory: 调用方不是登记时的 live Agent。')
    if (!agent.ctx.get('agents')?.roots().includes(agent)) throw new Error('memory: 子任务不能自动取得主会话的长期记忆。')
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    return combined
  }
  const definitions = [
    defineTool({
      name: 'avenlo_memory_search',
      description: '按关键词召回已经由用户批准的长期记忆。本刀不是语义向量检索；不会返回草稿、已取代或删除的内容。',
      parameters: {
        query: { type: 'string', required: true, description: '要回忆的关键词。' },
        category: { type: 'string', enum: ['user_fact', 'ai_background', 'shared_experience'], description: '可选的三类记忆归属。' },
        limit: { type: 'integer', description: '最多返回数量，1–20，默认 5；执行器检查上限。' },
      }, output,
      async execute(args, exec) {
        control(exec.agent, exec.signal)
        return { result: JSON.stringify(store.search(args.query, args.category as MemoryCategory | undefined, args.limit)) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_draft',
      description: '提出一条长期记忆草稿；不会立即成为已记忆。真实事件、用户表述与角色设定必须标明。更正用 replaces，派生内容保留 derived_from。',
      parameters: {
        category: { type: 'string', required: true, enum: ['user_fact', 'ai_background', 'shared_experience'] },
        text: { type: 'string', required: true, description: '候选正文，UTF-8 最多 4096 字节。' },
        detail: { type: 'string', required: true, description: '当前任务中支持该候选的来源说明。' },
        nature: { type: 'string', required: true, enum: ['reported', 'observed', 'fictional'], description: '表述、带事件引用的观察，或角色/模拟设定；批准不证明真实性。' },
        replaces: { type: 'string', description: '被更正的已生效条目身份。' },
        derived_from: { type: 'array', items: { type: 'string' }, description: '本条依赖的已生效条目。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        const draft = await store.propose({
          category: args.category as MemoryCategory, text: args.text,
          source: sourceOf(agent, args.detail, args.nature as MemorySource['nature']),
          ...args.replaces === undefined ? {} : { replaces: memoryId(args.replaces) },
          ...args.derived_from === undefined ? {} : { derivedFrom: args.derived_from.map(memoryId) },
        }, signal)
        return { result: JSON.stringify({ state: 'draft', draft }) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_review',
      description: '向用户展示一条或一批草稿并等待其批准/拒绝。一次回答可以处理多条；模型不能自报用户已经批准。',
      parameters: { ids: { type: 'array', required: true, items: { type: 'string' }, description: '本次展示的 1–8 个草稿身份。' } }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        return { result: JSON.stringify(await host.confirm(args.ids.map(memoryId), { agent, signal })) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_forget',
      description: '按用户当前要求忘记指定事实，包括旧版本及派生记忆。不会清除原对话或已发到远端模型的数据。',
      parameters: { ids: { type: 'array', required: true, items: { type: 'string' }, description: '本次忘记的 1–20 个条目身份。' } }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        if (args.ids.length > 20) throw new Error('memory: 一次最多忘记 20 个条目。')
        await store.forget(args.ids.map(memoryId), signal)
        return { result: JSON.stringify({ forgotten: args.ids }) }
      },
    }),
    defineTool({
      name: 'avenlo_recent_note',
      description: '保留一条已发生事件的短要点，不复制整段当前正文，不当作已批准长期事实。当前来源仍在正文时对本会话去重，压缩后可再加载。明确选择是否跨会话分享。',
      parameters: {
        text: { type: 'string', required: true },
        detail: { type: 'string', required: true, description: '要点来源说明，关联当前 Session 的真实任务输入。' },
        sharing: { type: 'string', required: true, enum: ['session', 'shared'] },
        memory_ids: { type: 'array', items: { type: 'string' }, description: '如依赖已批准记忆，必须列出身份，以便删除/更正传播。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        const source = sourceOf(agent, args.detail, 'reported')
        const event = agent.session.snapshotEvents().find(item => item.seq === source.seqs[0])
        if (event?.type === 'user/message') {
          const original = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
          if (args.text.trim() === original) throw new Error('memory: 请写短要点，不逐字复制当前会话正文。')
        }
        const note = await store.appendRecent({
          text: args.text, source, sharing: args.sharing as 'session' | 'shared',
          ...args.memory_ids === undefined ? {} : { memoryIds: args.memory_ids.map(memoryId) },
        }, signal)
        return { result: JSON.stringify({ retained: note.id, sharing: note.sharing }) }
      },
    }),
  ]
  const disposers = definitions.map(definition => agent.ctx.tools.register(definition))
  return () => { for (const dispose of disposers) dispose() }
}
