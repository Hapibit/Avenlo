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
  const petParameter = { type: 'string', description: '目标桌宠 ID（多宠时必填，可由 avenlo_pet_get 获取）。' } as const
  const definitions = [
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_get', description: '只读获取桌宠形象、动作、成长阶段与修订号（appearance.revision / 顶层 revision）；action/grow 前先调用。', parameters: { pet_id: petParameter }, output,
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        assertPetKeys({ ...args }, ['pet_id'], ['pet_id'], 'avenlo_pet_get')
        const petId = target(args.pet_id)
        return Promise.resolve({ result: JSON.stringify({ petId, ...store.viewFor(petId) }) })
      } }), { petId: 'pet_id' }, 'avenlo_pet_get'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_catalog', description: '只读获取桌宠全部合法动作目录（name/分类/参数）；调用 avenlo_pet_action 前先查。', parameters: { pet_id: petParameter }, output,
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
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_action', description: '播放桌宠动作（控电脑用 avenlo_observe_act，改人设用 avenlo_companion_profile_set）；需先取 appearance_revision 与合法 name。',
      parameters: {
        pet_id: petParameter,
        name: { type: 'string', required: true, examples: ['wave'], description: '动作名（取自 avenlo_pet_catalog）。' },
        appearance_revision: { type: 'integer', required: true, examples: [1], description: '形象修订号（取自 avenlo_pet_get 的 appearance.revision）。' },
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
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_stop', description: '请求停止桌宠当前动作（不保证已实际停止）。', parameters: { pet_id: petParameter }, output,
      execute(args, exec) {
        control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'avenlo_pet_stop')
        assertPetKeys({ ...args }, ['pet_id'], ['pet_id'], 'avenlo_pet_stop')
        return Promise.resolve({ result: JSON.stringify(store.stopFor(target(args.pet_id))) })
      } }), { petId: 'pet_id' }, 'avenlo_pet_stop'),
    withPetKeyAliases(defineTool({ name: 'avenlo_pet_grow', description: '按 event_id 幂等切换桌宠已配置成长阶段（不设 XP/不建阶段）；先用 avenlo_pet_get 取 stages 与 expected_revision。',
      parameters: {
        pet_id: petParameter,
        target_stage_id: { type: 'string', required: true, examples: ['stage-2'], description: '目标阶段 ID（取自 growth.stages）。' },
        event_id: { type: 'string', required: true, examples: ['grow-20261113-01'], description: '幂等事件 ID。' },
        expected_revision: { type: 'integer', required: true, examples: [1], description: '配置修订号（取自 avenlo_pet_get 顶层 revision）。' },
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
