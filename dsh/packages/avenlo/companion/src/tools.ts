/** 人设、可编辑模拟成长与本 Session 状态均由逻辑工具指令改变。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CompanionStore } from './store.ts'
import type { CompanionStyle, GrowthId, GrowthUpdate } from './types.ts'

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

/** 把调用时真实 Session/事件写入模拟附录来源，避免模型伪造身份。 */
function origin(agent: Agent): string {
  const seq = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')?.seq
  return `Session ${agent.session.id}; source ${seq ?? 'none'}; 逻辑工具指令，模拟特征而非真实经历`
}

/** 在登记句柄的同一 fiber 注册工具，不开放别域读取或私有模型链。 */
export function registerCompanionTools(owner: Context, agent: Agent, store: CompanionStore, publish: () => void, lifetime: AbortSignal): void {
  const control = (caller: Agent | undefined, signal: AbortSignal) => {
    if (caller !== agent || owner.get('agents')?.get(agent.id) !== agent) throw new Error('companion: calling Agent is not live')
    if (!owner.get('agents')?.roots().includes(agent)) throw new Error('companion: delegated tasks cannot change the global persona')
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    return combined
  }
  const definitions = [
    defineTool({
      name: 'avenlo_companion_get', description: '读取当前产品人设和可编辑模拟附录，及本会话当前模拟状态；不读取记忆库。', parameters: {}, output,
      async execute(_args, exec) { control(exec.agent, exec.signal); return { result: JSON.stringify({ persona: store.persona(), current: store.snapshot(agent.session.id) }) } },
    }),
    defineTool({
      name: 'avenlo_companion_profile_set',
      description: '按用户的明确要求修改唯一产品人设。临时语气要求不应自动改写长期设定；成长附录低于基础设定。',
      parameters: {
        name: { type: 'string', description: '用户为搭子选择的名字。' },
        description: { type: 'string', description: '用户选择的基础设定，最多 2048 UTF-8 字节。' },
        style_length: { type: 'string', enum: ['short', 'normal', 'long'] },
        sass: { type: 'integer', description: '调皮程度 0–2；独立于主动性。' },
        cute: { type: 'integer', description: '可爱表达 0–2。' },
        action: { type: 'integer', description: '文字动作表达 0–2，不等同真实桌宠动画。' },
        swear_level: { type: 'string', enum: ['off', 'light', 'mid', 'custom'] },
        custom_style: { type: 'string', description: '用户选择的额外表达风格。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        const style: Partial<CompanionStyle> = {
          ...args.style_length === undefined ? {} : { length: args.style_length as CompanionStyle['length'] },
          ...args.sass === undefined ? {} : { sass: args.sass },
          ...args.cute === undefined ? {} : { cute: args.cute },
          ...args.action === undefined ? {} : { action: args.action },
          ...args.swear_level === undefined ? {} : { swearLevel: args.swear_level as CompanionStyle['swearLevel'] },
          ...args.custom_style === undefined ? {} : { custom: args.custom_style },
        }
        await store.updatePersona({
          ...args.name === undefined ? {} : { name: args.name },
          ...args.description === undefined ? {} : { description: args.description },
          ...Object.keys(style).length === 0 ? {} : { style },
        }, signal)
        publish()
        return { result: JSON.stringify(store.persona()) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_growth',
      description: '按用户允许管理有界模拟成长附录：启停、添加、编辑或撤销。不是事实记忆，不自动写日记或调用成长模型。',
      parameters: {
        action: { type: 'string', required: true, enum: ['enable', 'disable', 'add', 'edit', 'remove'] },
        id: { type: 'string', description: '编辑或撤销时的条目身份。' },
        text: { type: 'string', description: '模拟特征正文，最多 240 UTF-8 字节。' },
        weight: { type: 'number', description: '显著程度 0–100。' },
        pinned: { type: 'boolean' }, enabled: { type: 'boolean' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        let result: object = {}
        if (args.action === 'enable' || args.action === 'disable') await store.setGrowthEnabled(args.action === 'enable', signal)
        else if (args.action === 'add') {
          if (args.text === undefined) throw new Error('companion: 添加模拟附录需要正文。')
          result = await store.addGrowth({
            text: args.text, source: origin(agent),
            ...args.weight === undefined ? {} : { weight: args.weight },
            ...args.pinned === undefined ? {} : { pinned: args.pinned },
            ...args.enabled === undefined ? {} : { enabled: args.enabled },
          }, signal)
        } else {
          if (args.id === undefined || args.id.length === 0) throw new Error('companion: 编辑/撤销需要条目身份。')
          if (args.action === 'remove') await store.removeGrowth(args.id as GrowthId, signal)
          else {
            const change: GrowthUpdate = {
              source: origin(agent),
              ...args.text === undefined ? {} : { text: args.text },
              ...args.weight === undefined ? {} : { weight: args.weight },
              ...args.pinned === undefined ? {} : { pinned: args.pinned },
              ...args.enabled === undefined ? {} : { enabled: args.enabled },
            }
            await store.editGrowth(args.id as GrowthId, change, signal)
          }
        }
        publish()
        return { result: JSON.stringify({ ...result, growthEnabled: store.persona().growthEnabled, growth: store.persona().growth }) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_mood', description: '改变搭子本会话当前的模拟表达状态；不推断用户情绪，不写近期或长期记忆。',
      parameters: {
        label: { type: 'string', description: '当前模拟状态的简短描述。' },
        reason: { type: 'string', required: true, description: '此次表达变化的真实任务来源，不冒充用户事实。' },
        energy_delta: { type: 'number' }, warmth_delta: { type: 'number' }, calm_delta: { type: 'number' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        await store.setMood(agent.session.id, {
          ...args.label === undefined ? {} : { label: args.label }, reason: args.reason,
          deltas: {
            ...args.energy_delta === undefined ? {} : { energy: args.energy_delta },
            ...args.warmth_delta === undefined ? {} : { warmth: args.warmth_delta },
            ...args.calm_delta === undefined ? {} : { calm: args.calm_delta },
          },
        }, signal)
        publish()
        return { result: JSON.stringify(store.snapshot(agent.session.id).mood) }
      },
    }),
  ]
  for (const definition of definitions) owner.tools.register(definition)
}
