/** 唯一产品人设文件和明确 Session scope 的 companion 当前态。 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import { CompanionStore } from './store.ts'
import { registerCompanionTools } from './tools.ts'
import type { CompanionLimits } from './types.ts'

export type { PersonaRecord, CompanionStyle, GrowthTrait, CompanionSnapshot, CompanionLimits } from './types.ts'
export type Config = CompanionLimits
export const Config: z<Config> = z.object({
  maxSnapshotBytes: z.number().step(1).min(512).max(16_384).default(16_384),
  maxGrowthEntries: z.number().step(1).min(1).max(30).default(12),
  maxVisibleGrowthEntries: z.number().step(1).min(1).max(12).default(8),
})
export const name = 'avenlo-companion'
export const inject = ['pluginState']

/** 打开一个人设拥有者；只向自己的域写入，不注册 section/context。 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(new Error('avenlo-companion disposed')) })
  const store = await CompanionStore.open(dshHomePath('avenlo', 'companion', 'persona.json'), config)
  lifetime.signal.throwIfAborted()
  await ctx.inject(['agents', 'tools'], async scope => {
    const installed = new Map<Agent, ReturnType<Context['inject']>>()
    const live = new Map<Agent, { owner: Context; handle: DomainHandle }>()
    const publish = () => {
      for (const [agent, entry] of live) {
        if (entry.owner.fiber.uid === null || scope.agents.get(agent.id) !== agent) continue
        entry.handle.write(store.snapshot(agent.session.id))
      }
    }
    const install = (agent: Agent): ReturnType<Context['inject']> => {
      const existing = installed.get(agent)
      if (existing !== undefined) return existing
      const fiber = agent.ctx.inject(['pluginState', 'tools'], async owner => {
        owner.effect(() => async () => {
          live.delete(agent)
          installed.delete(agent)
          await store.detachSession(agent.session.id)
        })
        await store.attachSession(agent.session.id)
        owner.fiber.assertActive()
        lifetime.signal.throwIfAborted()
        const handle = owner.pluginState.register('avenlo-companion', {
          scope: { kind: 'session', id: agent.session.id }, maxBytes: store.maxSnapshotBytes,
        })
        live.set(agent, { owner, handle })
        handle.write(store.snapshot(agent.session.id))
        registerCompanionTools(owner, agent, store, publish, lifetime.signal)
      })
      installed.set(agent, fiber)
      return fiber
    }
    scope.on('agent/created', async ({ agent }) => { await install(agent) })
    scope.on('agent/disposed', async ({ agent }) => { await installed.get(agent)?.dispose() })
    scope.effect(() => async () => {
      const fibers = [...installed.values()]
      installed.clear()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
      live.clear()
      await store.idle()
    })
    for (const agent of scope.agents.list()) await install(agent)
  })
}
