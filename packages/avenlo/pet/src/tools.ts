/** 所属根Agent真实工具；参数不能指定session或任意素材路径。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { LEGACY_PET_ID, parsePetId } from './collection.ts'
import type { PetStore } from './store.ts'
import type { PetCommandId, PetId } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloToolDeferral?: {
      registerAgentTool(
        agent: Agent,
        definition: ToolDefinition,
        options?: {
          readonly category?: string
          readonly keywords?: readonly string[]
          readonly eager?: boolean
        },
      ): () => void
    }
  }
}

const output = { schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } }, render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }] } as const
/**
 * Register pet tools for the Agent that owns their Session.
 * @param owner 根Agent工具fiber。
 * @param agent 实际所属Agent。
 * @param store 唯一桌宠Store。
 * @param lifetime 所属插件取消。
 */
export function registerPetTools(owner: Context, agent: Agent, store: PetStore, lifetime: AbortSignal): void {
  const control = (caller: Agent | undefined, signal: AbortSignal): AbortSignal => {
    const combined = AbortSignal.any([lifetime, signal]); combined.throwIfAborted()
    if (caller !== agent || owner.get('agents')?.get(agent.id) !== agent || !owner.get('agents')?.roots().includes(agent)) throw new Error('pet: live root agent required')
    return combined
  }
  const target = (petId: string | undefined): PetId => {
    if (petId !== undefined) return parsePetId(petId)
    let pets: ReturnType<PetStore['collectionView']>['pets']
    try { pets = store.collectionView().pets }
    catch (error) {
      if (error instanceof Error && error.message === 'pet: external collection state stale; refresh pending') throw new Error('pet: 桌宠列表正在同步，请指定 pet_id 或稍后重试', { cause: error })
      throw error
    }
    if (pets.length === 1 && pets[0]?.petId === LEGACY_PET_ID) return LEGACY_PET_ID
    throw new Error('pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id')
  }
  const petParameter = { type: 'string', description: '目标桌宠 ID；多宠或原桌宠已删除时必须指定。' } as const
  const definitions = [
    defineTool({ name: 'avenlo_pet_get', description: '读取指定桌宠的形象、动作和成长阶段；不读取人格或记忆。', parameters: { pet_id: petParameter }, output,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        const petId = target(args.pet_id)
        return Promise.resolve({ result: JSON.stringify({ petId, ...store.viewFor(petId) }) })
      } }),
    defineTool({ name: 'avenlo_pet_catalog', description: '读取指定桌宠形象的全部机械动作目录：动作池、分类、权重、移动参数与睡眠阶段；只读，不播放。', parameters: { pet_id: petParameter }, output,
      planAccess: 'read',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        const petId = target(args.pet_id), view = store.viewFor(petId), appearance = view.appearance
        if (appearance === null) return Promise.resolve({
          result: JSON.stringify({ petId, id: null, version: null, revision: null, actions: [], scheduler: null }),
        })
        return Promise.resolve({ result: JSON.stringify({ petId, ...store.catalogFor(petId, appearance.id, appearance.version) }) })
      } }),
    defineTool({ name: 'avenlo_pet_action', description: '要求指定桌宠执行当前形象的动作；新请求会替换该宠当前动作，受理不表示已播放，只有渲染回执能报告实际结果。', parameters: { pet_id: petParameter, name: { type: 'string', required: true }, appearance_revision: { type: 'integer', required: true } }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        const petId = target(args.pet_id)
        const record = store.playFor(
          petId, agent.session.id, args.name, args.appearance_revision, brandString<PetCommandId>(exec.rootCallId),
        )
        return { result: JSON.stringify(await store.waitForCommand(record, signal)) }
      } }),
    defineTool({ name: 'avenlo_pet_stop', description: '请求指定桌宠停止当前动作；取消请求不是实际停止证明。', parameters: { pet_id: petParameter }, output,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        return Promise.resolve({ result: JSON.stringify(store.stopFor(target(args.pet_id))) })
      } }),
    defineTool({ name: 'avenlo_pet_grow', description: '明确请求指定桌宠的用户已配置成长阶段，按事件去重；不设置XP、不创建阶段，换形须实际解码确认。', parameters: { pet_id: petParameter, target_stage_id: { type: 'string', required: true }, event_id: { type: 'string', required: true }, expected_revision: { type: 'integer', required: true } }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal), petId = target(args.pet_id)
        const view = await store.growFor(
          petId, agent.session.id, args.target_stage_id, args.event_id, args.expected_revision, signal, args.pet_id === undefined,
        )
        return { result: JSON.stringify({ petId, ...view }) }
      } }),
  ]
  const deferral = owner.get('avenloToolDeferral')
  for (const definition of definitions) {
    if (typeof deferral?.registerAgentTool === 'function') {
      owner.effect(() => deferral.registerAgentTool(agent, definition, {
        category: 'pet',
        keywords: ['桌宠', '宠物', '形象', '动作', '成长', 'pet', 'avatar', 'action', 'grow'],
      }))
    } else {
      owner.tools.register(definition)
    }
  }
}
