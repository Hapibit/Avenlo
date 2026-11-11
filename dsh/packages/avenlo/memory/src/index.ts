/** Avenlo 进程级记忆拥有者；近期只走唯一的官方 required context。 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-user-questions'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryStore } from './store.ts'
import { MemoryHost } from './approval.ts'
import { registerMemoryTools } from './tools.ts'
import type { MemoryLimits } from './types.ts'

export type { MemoryCategory, MemoryId, MemorySource, RecentNoteInput, RecentWriter, MemoryLimits } from './types.ts'
export { writeRecent } from './store.ts'

/** 两项配置只允许下调完整近期投影的硬顶。 */
export interface Config extends MemoryLimits {}
export const Config: z<Config> = z.object({
  maxRecentItems: z.number().step(1).min(1).max(8).default(8),
  maxRecentBytes: z.number().step(1).min(64).max(2048).default(2048),
})
export const name = 'avenlo-memory'
export const inject = ['systemPrompt']

/** 在本 Host fiber 打开唯一存储和 provider；Agent 生命周期只登记工具。 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-memory disposed')) })
  const store = await MemoryStore.open(dshHomePath('avenlo', 'memory'), config)
  lifetime.signal.throwIfAborted()
  const host = new MemoryHost(store, request => {
    const questions = ctx.get('userQuestions')
    if (questions === undefined) throw new Error('NO_PROVIDER: 当前运行组合没有用户问答提供方，草稿保持未批准。')
    return questions.ask(request)
  })
  ctx.systemPrompt.context({
    name: 'avenlo-memory:recent', order: 230, required: true, interpolate: false,
    text: context => {
      const agent = context.agent
      const agents = ctx.get('agents')
      if (agent === undefined || agents?.get(agent.id) !== agent || !agents.roots().includes(agent)) return ''
      return store.renderRecent(agent.session.id, new Set(agent.session.surface.nodes))
    },
  })
  const pendingShadows = new Map<SessionId, Set<number>>()
  const report = (error: unknown) => ctx.logger.warn(`avenlo-memory: 近期写入失败，未重做业务：${error instanceof Error ? error.message : String(error)}`)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'compaction/summary') {
      const pending = pendingShadows.get(session.id) ?? new Set<number>()
      for (const seq of event.data.shadowedSeqs) pending.add(seq)
      pendingShadows.set(session.id, pending)
    } else if (event.type === 'user/message') {
      const pending = pendingShadows.get(session.id)
      if (pending === undefined) return
      const visible = new Set<number>(session.surface.nodes)
      const committed = new Set([...pending].filter(seq => !visible.has(seq)))
      if (committed.size === 0) return
      for (const seq of committed) pending.delete(seq)
      if (pending.size === 0) pendingShadows.delete(session.id)
      void store.recordShadowed(session.id, committed).catch(report)
    } else if (event.type === 'turn/end') {
      void store.pruneRecent().catch(report)
    } else if (event.type === 'compaction/end') {
      pendingShadows.delete(session.id)
    }
  }, { global: true })
  await ctx.inject(['agents', 'tools'], scope => {
    const installed = new Map<Agent, () => void>()
    const install = (agent: Agent) => {
      if (!installed.has(agent)) installed.set(agent, registerMemoryTools(agent, store, host, lifetime.signal))
    }
    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/disposed', ({ agent }) => { installed.get(agent)?.(); installed.delete(agent) })
    scope.effect(() => () => { for (const dispose of installed.values()) dispose(); installed.clear() })
  })
  ctx.effect(() => async () => { pendingShadows.clear(); await store.idle() })
}
