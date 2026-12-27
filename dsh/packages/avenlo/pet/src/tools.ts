/** 所属根Agent真实工具；参数不能指定session或任意素材路径。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineTool, ToolArgsError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { LEGACY_PET_ID, parsePetId } from './collection.ts'
import { assertNotInPlanMode, isLiveRootAgent } from './runtime-helpers.ts'
import type { PetStore } from './store.ts'
import type { PetCommandId, PetId } from './types.ts'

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
    if (caller !== agent || !isLiveRootAgent(owner.get('agents'), agent)) throw new Error('pet: live root agent required')
    return combined
  }
  const formatAvailablePets = (pets: ReturnType<PetStore['collectionView']>['pets']): string => (
    pets.length === 0
      ? '无可用桌宠'
      : pets.map(p => (p.name.length > 0 ? `${p.petId}(${p.name})` : p.petId)).join(', ')
  )
  const tryReadAvailablePets = (): ReturnType<PetStore['collectionView']>['pets'] | undefined => {
    try { return store.collectionView().pets }
    catch (error) {
      if (error instanceof Error && error.message === 'pet: external collection state stale; refresh pending') return undefined
      throw error
    }
  }
  const target = (petId: string | undefined): PetId => {
    if (petId !== undefined) {
      let parsed: PetId
      try { parsed = parsePetId(petId) }
      catch {
        const available = tryReadAvailablePets()
        const suffix = available !== undefined ? `（当前可用 pet_id：${formatAvailablePets(available)}）` : ''
        throw new ToolArgsError([`pet: 无效的 pet_id "${petId}"${suffix}`])
      }
      const available = tryReadAvailablePets()
      if (available !== undefined && !available.some(p => p.petId === parsed)) {
        throw new ToolArgsError([`pet: 未找到桌宠 "${parsed}"（当前可用 pet_id：${formatAvailablePets(available)}）`])
      }
      return parsed
    }
    const pets = tryReadAvailablePets()
    if (pets === undefined) throw new Error('pet: 桌宠列表正在同步，请指定 pet_id 或稍后重试')
    if (pets.length === 1 && pets[0]?.petId === LEGACY_PET_ID) return LEGACY_PET_ID
    throw new ToolArgsError([
      `pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id（当前可用：${formatAvailablePets(pets)}）`,
    ])
  }
  const assertPetKeys = (
    raw: Record<string, unknown>,
    allowed: readonly string[],
    canonical: readonly string[],
    toolName: string,
  ): void => {
    const allowedSet = new Set(allowed)
    const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowedSet.has(key))
    if (unknown.length > 0) {
      throw new ToolArgsError([`pet (${toolName}): 不支持的参数字段 ${unknown.join(', ')}（可用：${canonical.join(', ')}）`])
    }
  }
  const normalizePetAliasRecord = (
    rawArgs: unknown,
    aliases: Readonly<Record<string, string>>,
    toolName: string,
    strictConflict: boolean,
  ): unknown => {
    if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return rawArgs
    const next: Record<string, unknown> = { ...(rawArgs as Record<string, unknown>) }
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (!Object.hasOwn(next, alias) || next[alias] === undefined) continue
      if (Object.hasOwn(next, canonical) && next[canonical] !== undefined) {
        if (strictConflict) {
          throw new ToolArgsError([`pet (${toolName}): 请勿同时传入 ${canonical} 与别名 ${alias}`])
        }
        continue
      }
      next[canonical] = next[alias]
      Reflect.deleteProperty(next, alias)
    }
    return next
  }
  const withPetKeyAliases = (
    tool: ToolDefinition,
    aliases: Readonly<Record<string, string>>,
    toolName: string,
  ): ToolDefinition => ({
    ...tool,
    ...(typeof tool.isConcurrencySafe === 'function'
      ? {
        isConcurrencySafe(rawArgs) {
          return typeof tool.isConcurrencySafe === 'function'
            ? tool.isConcurrencySafe(normalizePetAliasRecord(rawArgs, aliases, toolName, false))
            : false
        },
      }
      : {}),
    execute(rawArgs, exec) {
      return tool.execute(normalizePetAliasRecord(rawArgs, aliases, toolName, true), exec)
    },
  })
  const petParameter = { type: 'string', description: '目标桌宠 ID（多宠或原桌宠已删除时必填，可先由 avenlo_pet_get 返回的 petId 确认）。' } as const
  const definitions = [
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_get', description: '读取指定桌宠的形象、动作、成长阶段与修订号（appearance.revision / 顶层 revision）；调用 action/grow 前应先读此工具。不读取人格或记忆。', parameters: { pet_id: petParameter }, output,
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        assertPetKeys({ ...args }, ['pet_id'], ['pet_id'], 'avenlo_pet_get')
        const petId = target(args.pet_id)
        return Promise.resolve({ result: JSON.stringify({ petId, ...store.viewFor(petId) }) })
      } }), { petId: 'pet_id' }, 'avenlo_pet_get'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_catalog', description: '读取指定桌宠形象的全部机械动作目录（动作名 name、分类、权重、移动参数与睡眠阶段）；调用 avenlo_pet_action 前应先查此目录确认合法 name。只读，不播放。', parameters: { pet_id: petParameter }, output,
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        assertPetKeys({ ...args }, ['pet_id'], ['pet_id'], 'avenlo_pet_catalog')
        const petId = target(args.pet_id), view = store.viewFor(petId), appearance = view.appearance
        if (appearance === null) return Promise.resolve({
          result: JSON.stringify({ petId, id: null, version: null, revision: null, actions: [], scheduler: null }),
        })
        return Promise.resolve({ result: JSON.stringify({ petId, ...store.catalogFor(petId, appearance.id, appearance.version) }) })
      } }), { petId: 'pet_id' }, 'avenlo_pet_catalog'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_action', description: '仅控制桌面宠物动画与动作；操控电脑软件窗口改用 avenlo_observe_act，改搭子称呼/性格/风格改用 avenlo_companion_profile_set。要求指定桌宠执行当前形象的动作；调用前请先用 avenlo_pet_get 获取 appearance_revision 并用 avenlo_pet_catalog 获取合法动作名 name。新请求会替换当前动作，只有渲染回执能报告实际结果。',
      parameters: {
        pet_id: petParameter,
        name: { type: 'string', required: true, examples: ['wave'], description: '目标动作名，须取自 avenlo_pet_catalog 返回的 actions 列表。' },
        appearance_revision: { type: 'integer', required: true, examples: [1], description: '当前形象修订号，须取自 avenlo_pet_get 返回的 appearance.revision。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'avenlo_pet_action')
        assertPetKeys({ ...args }, ['pet_id', 'name', 'appearance_revision'], ['pet_id', 'name', 'appearance_revision'], 'avenlo_pet_action')
        const petId = target(args.pet_id)
        const record = store.playFor(
          petId, agent.session.id, args.name, args.appearance_revision, brandString<PetCommandId>(exec.callId),
        )
        return { result: JSON.stringify(await store.waitForCommand(record, signal)) }
      } }), { petId: 'pet_id', appearanceRevision: 'appearance_revision' }, 'avenlo_pet_action'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_stop', description: '请求指定桌宠停止当前动作；取消请求不是实际停止证明。', parameters: { pet_id: petParameter }, output,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'avenlo_pet_stop')
        assertPetKeys({ ...args }, ['pet_id'], ['pet_id'], 'avenlo_pet_stop')
        return Promise.resolve({ result: JSON.stringify(store.stopFor(target(args.pet_id))) })
      } }), { petId: 'pet_id' }, 'avenlo_pet_stop'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_grow', description: '明确请求指定桌宠切换到用户已配置的成长阶段，按 event_id 去重；调用前先用 avenlo_pet_get 获取 stages 与当前 expected_revision。不设置 XP、不创建阶段。',
      parameters: {
        pet_id: petParameter,
        target_stage_id: { type: 'string', required: true, examples: ['stage-2'], description: '目标成长阶段 ID，须取自 avenlo_pet_get 返回的 growth.stages。' },
        event_id: { type: 'string', required: true, examples: ['grow-20261113-01'], description: '本次成长请求的唯一幂等事件 ID（防止重试重复触发）。' },
        expected_revision: { type: 'integer', required: true, examples: [1], description: '当前宠物配置修订号，须取自 avenlo_pet_get 返回的顶层 revision 字段。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'avenlo_pet_grow')
        assertPetKeys({ ...args }, ['pet_id', 'target_stage_id', 'event_id', 'expected_revision'], ['pet_id', 'target_stage_id', 'event_id', 'expected_revision'], 'avenlo_pet_grow')
        const petIdArg = args.pet_id, petId = target(petIdArg)
        let view: Awaited<ReturnType<PetStore['growFor']>>
        try {
          view = await store.growFor(
            petId, agent.session.id, args.target_stage_id, args.event_id, args.expected_revision, signal, petIdArg === undefined,
          )
        } catch (error) {
          if (error instanceof Error && (
            error.message === 'pet: 存在多个桌宠或原桌宠已删除，请指定 pet_id'
            || error.message === 'pet: unknown or removed pet'
          )) {
            const available = tryReadAvailablePets()
            const suffix = available !== undefined ? `（当前可用：${formatAvailablePets(available)}）` : ''
            throw new ToolArgsError([`${error.message}${suffix}`])
          }
          throw error
        }
        return { result: JSON.stringify({ petId, ...view }) }
      } }), {
      petId: 'pet_id',
      targetStageId: 'target_stage_id',
      eventId: 'event_id',
      expectedRevision: 'expected_revision',
    }, 'avenlo_pet_grow'),
  ]
  for (const definition of definitions) {
    owner.tools.register(definition)
  }
}
