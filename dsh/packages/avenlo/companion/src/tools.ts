/** 人设、可编辑模拟成长与本 Session 状态均由逻辑工具指令改变。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { CompanionStore } from './store.ts'
import type { CompanionStyle, GrowthId, GrowthUpdate } from './types.ts'
import { CompanionHost } from './approval.ts'
import { checkGrowthRetention, growthCandidate } from './growth-retention.ts'
import { registerLifestyleTools } from './lifestyle-tools.ts'
import { registerPersonalTodoTool } from './personal-todo-tool.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import type { AvenloCompanionUpdatedKind } from '@deepseek-ai/dsh-plugin-state'
import { emitCompanionUpdated } from './events.ts'
import { isPersonalHistoryIsolatedLens, readMemorySessionLens } from './index-runtime-helpers.ts'
import { inspectCompanionSession } from './session-evidence.ts'
import { renderCompanionGetOutput } from './tool-render.ts'
import { assertNotInPlanMode, getOptionalService, hasAsciiControlChar, isLiveRootAgent, pickDefined, verifiedPetTextForEvent, verifiedVoiceTextForEvent } from './shared.ts'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-questions'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Final ASR text issued by the live voice owner; internal handoffs use `avenlo-voice`. */
    'user-voice': { kind: 'user'; form: 'voice-final'; skydive?: true; callToken: string; transcriptId: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host 侧只读实时语音通话存在状态与本轮真 ASR 定稿核验服务。 */
    avenloVoicePresence: {
      hasActiveCall(sessionId?: string): boolean
      activeCallCount(): number
      verifiedAsrTextForMessage?(sessionId: string, messageId: string): string | undefined
      currentSkydiveInstruction?(sessionId: string, messageId: string): string | undefined
    }
    /** Host 侧只读已核验桌宠输入来源服务（绑定 sessionId + messageId + requestId，纯内存零落盘）。 */
    avenloPetPresence: {
      verifiedPetTextForMessage?(sessionId: string, messageId: string): string | undefined
      isVerifiedPetMessage?(sessionId: string, messageId: string, requestId?: string): boolean
    }
  }
}

interface OwnerSourceLike {
  readonly kind: string
  readonly [key: string]: unknown
}

function isVoiceFinalSource(source: OwnerSourceLike): boolean {
  if (source.kind !== 'user' || !('form' in source) || source.form !== 'voice-final') return false
  if ('skydive' in source && typeof source.skydive !== 'boolean') return false
  if (!('callToken' in source) || typeof source.callToken !== 'string' || source.callToken.length === 0) return false
  if (!('transcriptId' in source) || typeof source.transcriptId !== 'string' || source.transcriptId.length === 0) return false
  return Object.keys(source).every(key => ['kind', 'form', 'skydive', 'callToken', 'transcriptId'].includes(key))
}

function isHostTextSource(source: OwnerSourceLike): boolean {
  if (!('rpcId' in source) || typeof source.rpcId !== 'string' || source.rpcId.length === 0) return false
  if ('form' in source && source.form !== undefined) return false
  return Object.keys(source).every(key => ['kind', 'rpcId', 'clientTimeZone'].includes(key))
}

function isOwnerUserSource(source: OwnerSourceLike): boolean {
  if (source.kind !== 'user') return false
  if ('principal' in source && source.principal !== undefined) return false
  return isVoiceFinalSource(source) || isHostTextSource(source)
}

function isQqOwnerBridgeSource(source: OwnerSourceLike): boolean {
  if (source.kind !== 'user') return false
  if ('principal' in source && source.principal !== undefined) return false
  return 'origin' in source && source.origin === 'avenlo-qq-owner'
}

function assertNoUnknownCompanionKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  canonical: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(raw).filter(key => raw[key] !== undefined && !allowed.has(key))
  if (unknown.length > 0) {
    throw new ToolArgsError([`companion ${label}: 不支持的参数字段 ${unknown.join(', ')}${canonical.length > 0 ? `（可用：${canonical.join(', ')}）` : '（该工具不接受参数）'}`])
  }
}

function pickCompanionAlias(
  raw: Record<string, unknown>,
  primary: string,
  alias: string,
  label: string,
): { readonly present: boolean; readonly value: unknown } {
  const hasPrimary = Object.hasOwn(raw, primary) && raw[primary] !== undefined
  const hasAlias = Object.hasOwn(raw, alias) && raw[alias] !== undefined
  if (hasPrimary && hasAlias) throw new ToolArgsError([`companion ${label}: 请勿同时传入 ${primary} 与别名 ${alias}`])
  if (hasPrimary) return { present: true, value: raw[primary] }
  if (hasAlias) return { present: true, value: raw[alias] }
  return { present: false, value: undefined }
}

function readCompanionNumberAlias(raw: Record<string, unknown>, primary: string, alias: string, label: string): number | undefined {
  const picked = pickCompanionAlias(raw, primary, alias, label)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'number' || !Number.isFinite(picked.value)) {
    throw new ToolArgsError([`companion ${label}: ${primary} 必须为有限数字`])
  }
  return picked.value
}

function readCompanionIntAlias(raw: Record<string, unknown>, primary: string, alias: string, label: string): number | undefined {
  const picked = pickCompanionAlias(raw, primary, alias, label)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'number' || !Number.isSafeInteger(picked.value)) {
    throw new ToolArgsError([`companion ${label}: ${primary} 必须为安全整数`])
  }
  return picked.value
}

function readCompanionStringAlias(raw: Record<string, unknown>, primary: string, alias: string, label: string): string | undefined {
  const picked = pickCompanionAlias(raw, primary, alias, label)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'string') throw new ToolArgsError([`companion ${label}: ${primary} 必须为字符串`])
  return picked.value
}

function readCompanionBoolAlias(raw: Record<string, unknown>, primary: string, alias: string, label: string): boolean | undefined {
  const picked = pickCompanionAlias(raw, primary, alias, label)
  if (!picked.present) return undefined
  if (typeof picked.value !== 'boolean') throw new ToolArgsError([`companion ${label}: ${primary} 必须为布尔值`])
  return picked.value
}

function readCompanionStringArrayAlias(raw: Record<string, unknown>, primary: string, alias: string, label: string): string[] | undefined {
  const picked = pickCompanionAlias(raw, primary, alias, label)
  if (!picked.present) return undefined
  if (!Array.isArray(picked.value) || picked.value.some(item => typeof item !== 'string')) {
    throw new ToolArgsError([`companion ${label}: ${primary} 必须为字符串数组`])
  }
  return picked.value as string[]
}

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string', required: true } } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

const companionGetOutput = {
  schema: output.schema,
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: renderCompanionGetOutput(value.result) }],
} as const

function assertIntRange(value: number | undefined, min: number, max: number, label: string, field: string): void {
  if (value === undefined) return
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolArgsError([`companion ${label}: ${field} 必须为 ${min}–${max} 的整数`])
  }
}

function assertFloatRange(
  value: number | undefined,
  min: number,
  max: number,
  label: string,
  field: string,
  hint?: string,
): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value < min || value > max) {
    const suffix = hint === undefined ? '' : `（${hint}）`
    throw new ToolArgsError([`companion ${label}: ${field} 必须在 [${min}, ${max}] 范围内${suffix}，当前收到 ${String(value)}`])
  }
}

function assertUtf8Bytes(value: string | undefined, maxBytes: number, label: string, field: string, allowEmpty = false): void {
  if (value === undefined) return
  if (!allowEmpty && value.trim().length === 0) {
    throw new ToolArgsError([`companion ${label}: ${field} 不能为空`])
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new ToolArgsError([`companion ${label}: ${field} 不能超过 ${maxBytes} UTF-8 字节`])
  }
}

function inputTextForEvent(agent: Agent, event: SessionEvent): string {
  if (event.type !== 'user/message') return ''
  const verifiedPet = verifiedPetTextForEvent(agent, event)
  if (verifiedPet !== undefined) return verifiedPet
  const verifiedVoice = verifiedVoiceTextForEvent(agent, event)
  if (verifiedVoice !== undefined) return verifiedVoice
  return event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/** 把调用时真实 Session/事件写入模拟附录来源，避免模型伪造身份。 */
function origin(
  agent: Agent, events: readonly SessionEvent[], signal: AbortSignal, action: 'add' | 'edit' | 'remove',
  seq?: number, callId?: string, generation?: CompanionGenerationBridge,
): { source: string; texts: string[]; sourceSeq: number; record?: ReturnType<CompanionGenerationBridge['authorizeGrowth']> } {
  const isVerifiedHumanEvent = (event: (typeof events)[number]): boolean =>
    event.type === 'user/message' && agent.session.isOwnSeq(event.seq) && (
      event.data.source.kind === 'user'
      || verifiedPetTextForEvent(agent, event) !== undefined
      || verifiedVoiceTextForEvent(agent, event) !== undefined
    )
  const isEligible = (event: (typeof events)[number]): boolean =>
    isVerifiedHumanEvent(event)
    || (event.type === 'user/message' && agent.session.isOwnSeq(event.seq)
      && event.data.source.kind === 'avenlo-companion-generation' && event.data.source.purpose === 'growth-evolution')
  const userInputs = events.filter(isVerifiedHumanEvent)
  const call = events.findLast(event => event.type === 'tool/call' && event.data.callId === callId && agent.session.isOwnSeq(event.seq))
  const start = call?.type === 'tool/call'
    ? events.findLast(event =>
      event.type === 'turn/start' && event.data.turn === call.data.turn && agent.session.isOwnSeq(event.seq) && event.seq < call.seq)
    : undefined
  const current = start === undefined || call === undefined
    ? []
    : events.filter(event => isEligible(event) && event.seq > start.seq && event.seq < call.seq)
  let input: (typeof events)[number] | undefined
  if (seq !== undefined) {
    input = events.find(event => event.seq === seq && isEligible(event))
  } else {
    const latestCurrent = current.at(-1)
    if (latestCurrent !== undefined) {
      input = latestCurrent
    } else if (userInputs.length === 1 && current.length === 0) {
      input = userInputs[0]
    } else {
      const refs = current.slice(-8).map(event => ({
        seq: event.seq,
        text: inputTextForEvent(agent, event).slice(0, 120),
      }))
      throw new Error(`companion: 请根据本回合原话明确指定 source_seq 后重试。source_refs=${JSON.stringify(refs)}`)
    }
  }
  if (input?.type !== 'user/message') throw new Error('companion: source_seq 必须指向本会话用户输入。')
  const verifiedPet = verifiedPetTextForEvent(agent, input)
  const verifiedVoice = verifiedVoiceTextForEvent(agent, input)
  if (input.data.source.kind === 'user' || verifiedPet !== undefined || verifiedVoice !== undefined) {
    if (input.data.source.kind === 'user' && !isOwnerUserSource(input.data.source)) {
      if (isQqOwnerBridgeSource(input.data.source)) {
        throw new Error('companion: QQ 远程桥接轮次不支持直接修改成长附录，请在桌面端对话中操作。')
      }
      throw new Error('companion: 无法确认用户入口来源，请从用户对话入口重试。')
    }
    if (start === undefined || call?.type !== 'tool/call' || input.seq <= start.seq || input.seq >= call.seq) {
      throw new Error('companion: 成长来源不属于当前模型回合。')
    }
    const texts = userInputs
      .filter(event => event.seq >= input.seq && event.seq < call.seq)
      .map(event => inputTextForEvent(agent, event))
    return { source: `Session ${agent.session.id}; source ${input.seq}; 逻辑工具指令，模拟特征而非真实经历`, texts, sourceSeq: input.seq }
  }
  if (input.data.source.kind === 'avenlo-companion-generation' && input.data.source.purpose === 'growth-evolution') {
    if (start === undefined || call?.type !== 'tool/call' || input.seq <= start.seq || input.seq >= call.seq) {
      throw new Error('companion: 成长来源不属于当前模型回合。')
    }
    if (generation === undefined) throw new Error('companion: 成长演化授权桥不可用。')
    if (action !== 'add') throw new Error('companion: 设置页的演化请求仅允许追加成长特征。')
    const record = generation.authorizeGrowth(agent, input.data.source.requestId, input.data.id, signal, call.data.turn)
    const texts = events
      .filter(event =>
        event.type === 'user/message'
        && agent.session.isOwnSeq(event.seq)
        && event.seq > start.seq
        && event.seq < call.seq
        && (event.seq === input.seq || isVerifiedHumanEvent(event)))
      .map(event => inputTextForEvent(agent, event))
    return {
      source: `Session ${agent.session.id}; source ${input.seq}; 成长演化请求 ${input.data.source.requestId}，模拟特征而非真实经历`,
      texts,
      sourceSeq: input.seq,
      record,
    }
  }
  throw new Error('companion: source_seq 必须指向本会话用户输入。')
}

/** 在登记句柄的同一 fiber 注册工具，不开放别域读取或私有模型链。
 * @param owner - 登记工具并拥有卸载清理的 fiber 上下文。
 * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
 * @param store - 当前 Host 已打开的唯一领域存储。
 * @param publish - 提交成功后向自身状态域发布的回调。
 * @param lifetime - 所属 Host 的卸载信号。
 * @param generation - 界面与工具共同使用的单次生成授权桥。
 * @param onUpdated - 可选的已提交领域更新广播回调（默认触发 `avenlo/companion-updated`）。
 */
export function registerCompanionTools(
  owner: Context,
  agent: Agent,
  store: CompanionStore,
  publish: (changed?: boolean, options?: { readonly forcePluginState?: boolean }) => void,
  lifetime: AbortSignal,
  generation?: CompanionGenerationBridge,
  onUpdated: (kind: AvenloCompanionUpdatedKind) => void = (kind) => { emitCompanionUpdated(owner, kind) },
): void {
  const host = new CompanionHost(store, (request) => {
    const questions = owner.get('userQuestions')
    if (questions === undefined) throw new Error('NO_PROVIDER: 当前运行组合没有基础人设确认的用户问答提供方。')
    return questions.ask(request)
  })
  const control = (caller: Agent | undefined, signal: AbortSignal) => {
    if (caller !== agent || owner.get('agents')?.get(agent.id) !== agent) throw new Error('companion: calling Agent is not live')
    if (!isLiveRootAgent(owner, agent)) throw new Error('companion: delegated tasks cannot change the global persona')
    const combined = AbortSignal.any([lifetime, signal])
    combined.throwIfAborted()
    return combined
  }
  const definitions = [
    defineTool({
      name: 'avenlo_companion_get', description: '读取全局人设、可见模拟成长、已回落心情与已结算模拟生理，另附本会话表达姿态；不读取记忆库。', parameters: {}, output: companionGetOutput,
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      execute(rawArgs, exec) {
        return new Promise((resolve) => {
          control(exec.agent, exec.signal)
          assertNoUnknownCompanionKeys({ ...rawArgs }, new Set(), [], 'get')
          const sessionLens = readMemorySessionLens(owner, agent.session.id)
          const isIsolated = isPersonalHistoryIsolatedLens(sessionLens)
          const isIncognito = sessionLens === 'incognito'
          const rawPersona = store.persona()
          const rawCurrent = store.snapshot(agent.session.id)
          const sanitizeStyle = (style: typeof rawPersona.style) => {
            if (!isIncognito) return style
            const nextStyle = { ...style, custom: '' }
            delete nextStyle.userAddresses
            return nextStyle
          }
          const persona = isIsolated
            ? { ...rawPersona, style: sanitizeStyle(rawPersona.style), growth: [] }
            : rawPersona
          const current = isIsolated
            ? { ...rawCurrent, persona: { ...rawCurrent.persona, style: sanitizeStyle(rawCurrent.persona.style) }, growth: [] }
            : rawCurrent
          resolve({ result: JSON.stringify({ persona, current }) })
        })
      },
    }),
    defineTool({
      name: 'avenlo_companion_profile_set',
      description: '用户要求改称呼（如「以后叫我老板」）、改搭子名、改长期语气/性格/脾气滑杆时首选本工具，勿只写 avenlo_memory_remember；仅本轮临时调语气用 avenlo_companion_posture。按用户的明确要求修改唯一产品人设；成长附录低于基础设定。',
      parameters: {
        name: { type: 'string', description: '用户为搭子选择的名字（非空，<= 128 UTF-8 字节）。' },
        description: { type: 'string', description: '用户选择的基础设定，最多 2048 UTF-8 字节。' },
        style_length: { type: 'string', enum: ['short', 'normal', 'long'], description: '回复篇幅偏好：short 简短 / normal 适中 / long 详尽。' },
        sass: { type: 'integer', description: '兼容调皮档位 0–2（温和 / 自然 / 俏皮活泼）；与 playfulness 同步映射，独立于主动程度。' },
        playfulness: { type: 'integer', description: '调皮程度 0–100（温和到俏皮活泼）；独立于主动程度。' },
        proactivity: { type: 'integer', description: '主动程度 0–100（安静免打扰到积极陪伴）；独立于调皮程度。' },
        cute: { type: 'integer', description: '可爱表达 0–2。' },
        action: { type: 'integer', description: '文字动作表达 0–2，不等同真实桌宠动画。' },
        swear_level: { type: 'string', enum: ['off', 'light', 'mid', 'custom'], description: '口癖/吐槽强度：off 关闭 / light 轻度 / mid 中度 / custom 使用 swear_words。' },
        swear_words: { type: 'array', items: { type: 'string' }, description: '用户选择的词表，最多 12 项，每项非空且最多 64 UTF-8 字节；空列表清除词表。' },
        filler: { type: 'boolean', description: '是否使用语气词；省略保留当前值。' },
        self_mock: { type: 'boolean', description: '是否使用自嘲表达；省略保留当前值。' },
        custom_style: { type: 'string', description: '用户选择的额外表达风格（<= 1200 UTF-8 字节，传空串清除）。' },
        user_addresses: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true, description: '用户希望被叫的称呼（1–32 UTF-8 字节）。' },
              scene: { type: 'string', enum: ['default', 'casual', 'focus', 'late_night', 'hype'], description: '可选适用场景（default 日常 / casual 闲聊 / focus 专注 / late_night 深夜 / hype 开心）。' },
            },
          },
          description: '用户自定的搭子称呼池（最多 8 个）；传空数组清除自定义称呼。',
        },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'profile')
        const canonicalKeys = [
          'name', 'description', 'style_length', 'sass', 'playfulness', 'proactivity',
          'cute', 'action', 'swear_level', 'swear_words', 'filler', 'self_mock', 'custom_style', 'user_addresses',
        ]
        const allowedKeys = new Set([
          ...canonicalKeys,
          'styleLength', 'swearLevel', 'swearWords', 'selfMock', 'customStyle', 'userAddresses',
        ])
        const rawArgs: Record<string, unknown> = { ...args }
        assertNoUnknownCompanionKeys(rawArgs, allowedKeys, canonicalKeys, 'profile')
        const rawStyleLength = readCompanionStringAlias(rawArgs, 'style_length', 'styleLength', 'profile')
        if (rawStyleLength !== undefined && rawStyleLength !== 'short' && rawStyleLength !== 'normal' && rawStyleLength !== 'long') {
          throw new ToolArgsError(['companion profile: style_length 必须为 short / normal / long'])
        }
        const rawSwearLevel = readCompanionStringAlias(rawArgs, 'swear_level', 'swearLevel', 'profile')
        if (rawSwearLevel !== undefined && rawSwearLevel !== 'off' && rawSwearLevel !== 'light' && rawSwearLevel !== 'mid' && rawSwearLevel !== 'custom') {
          throw new ToolArgsError(['companion profile: swear_level 必须为 off / light / mid / custom'])
        }
        const rawSwearWords = readCompanionStringArrayAlias(rawArgs, 'swear_words', 'swearWords', 'profile')
        if (rawSwearWords !== undefined) {
          if (rawSwearWords.length > 12) throw new ToolArgsError(['companion profile: swear_words 最多 12 项'])
          for (const [idx, word] of rawSwearWords.entries()) {
            assertUtf8Bytes(word, 64, 'profile', `swear_words[${idx}]`)
          }
        }
        const rawSelfMock = readCompanionBoolAlias(rawArgs, 'self_mock', 'selfMock', 'profile')
        const rawCustomStyle = readCompanionStringAlias(rawArgs, 'custom_style', 'customStyle', 'profile')
        assertUtf8Bytes(args.name, 128, 'profile', 'name')
        assertUtf8Bytes(args.description, 2048, 'profile', 'description', true)
        assertUtf8Bytes(rawCustomStyle, 1200, 'profile', 'custom_style', true)
        assertIntRange(args.sass, 0, 2, 'profile', 'sass')
        assertIntRange(args.cute, 0, 2, 'profile', 'cute')
        assertIntRange(args.action, 0, 2, 'profile', 'action')
        assertIntRange(args.playfulness, 0, 100, 'profile', 'playfulness')
        assertIntRange(args.proactivity, 0, 100, 'profile', 'proactivity')
        const pickedAddresses = pickCompanionAlias(rawArgs, 'user_addresses', 'userAddresses', 'profile')
        let userAddresses: CompanionStyle['userAddresses']
        if (pickedAddresses.present) {
          if (!Array.isArray(pickedAddresses.value)) {
            throw new ToolArgsError(['companion profile: user_addresses 必须为数组'])
          }
          if (pickedAddresses.value.length > 8) {
            throw new ToolArgsError(['companion profile: user_addresses 最多 8 个'])
          }
          userAddresses = pickedAddresses.value.map((entry: unknown, idx: number) => {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
              throw new ToolArgsError(['companion profile: user_addresses 每项必须为对象'])
            }
            const item = entry as Record<string, unknown>
            const badItemKeys = Object.keys(item).filter(k => item[k] !== undefined && k !== 'name' && k !== 'scene')
            if (badItemKeys.length > 0) {
              throw new ToolArgsError([`companion profile: user_addresses[] 不支持的参数字段 ${badItemKeys.join(', ')}（可用：name, scene）`])
            }
            if (typeof item['name'] !== 'string') throw new ToolArgsError(['companion profile: user_addresses[].name 必须为字符串'])
            assertUtf8Bytes(item['name'], 32, 'profile', `user_addresses[${idx}].name`)
            const scene = item['scene']
            if (scene !== undefined && scene !== 'default' && scene !== 'casual' && scene !== 'focus' && scene !== 'late_night' && scene !== 'hype') {
              throw new ToolArgsError(['companion profile: user_addresses[].scene 必须为 default / casual / focus / late_night / hype'])
            }
            return { name: item['name'], ...pickDefined({ scene }) }
          })
        }
        const style: Partial<CompanionStyle> = pickDefined({
          length: rawStyleLength, sass: args.sass, playfulness: args.playfulness, proactivity: args.proactivity,
          cute: args.cute, action: args.action, swearLevel: rawSwearLevel, swearWords: rawSwearWords,
          filler: args.filler, selfMock: rawSelfMock, custom: rawCustomStyle, userAddresses,
        })
        const patch = pickDefined({
          name: args.name, description: args.description, style: Object.keys(style).length === 0 ? undefined : style,
        })
        if (Object.keys(patch).length === 0) {
          throw new ToolArgsError(['companion profile: 请至少提供一个要修改的合法设定字段（如 name / description / custom_style）。'])
        }
        const prevPreset = store.currentVibePreset()
        const prevProactivity = store.proactivity()
        const decision = await host.updatePersona(patch, { agent, signal })
        if (decision.applied) {
          publish()
          onUpdated('persona')
          if (prevPreset !== store.currentVibePreset() || prevProactivity !== store.proactivity()) onUpdated('vibe')
        }
        return { result: JSON.stringify(decision.applied ? decision.persona : { cancelled: true, persona: decision.persona }) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_growth',
      description: '在本主回合内追加、编辑或撤销有界模拟成长。总开关只归用户入口；不是事实记忆，不写日记或调用额外模型。',
      parameters: {
        action: { type: 'string', required: true, enum: ['add', 'edit', 'remove'], description: '操作类型：add 追加模拟成长（需 text）、edit 修改已有条目（需 id）、remove 撤销条目（需 id）。' },
        id: { type: 'string', description: '编辑（edit）或撤销（remove）时的稳定条目 ID，请先通过 avenlo_companion_get 获取。' },
        text: { type: 'string', description: '模拟特征正文，最多 240 UTF-8 字节。' },
        weight: { type: 'number', description: '显著程度 0–100。' },
        pinned: { type: 'boolean', description: '是否置顶该条模拟成长以优先保留进上下文（默认 false）。' },
        enabled: { type: 'boolean', description: '是否启用该单条成长参与表达（默认 true；全局成长总开关仅由用户控制）。' },
        layer: { type: 'string', enum: ['evidence', 'pattern', 'trait'], description: '可选 PersonaTree 层级（evidence 原始证据 / pattern 行为情绪模式 / trait 稳定特质）。' },
        stream: { type: 'string', enum: ['trait', 'subjective_insight'], description: '可选 DualMem 流分类（trait 常规成长 / subjective_insight 角色主观洞察）。' },
        parent_id: { type: 'string', description: '可选 PersonaTree 上层父节点 ID。' },
        evidence_memory_ids: { type: 'array', items: { type: 'string' }, description: '可选绑定的客观记忆 ID（最多 8 个），源记忆被遗忘或更正时自动降权。' },
        evidence_status: { type: 'string', enum: ['grounded', 'needs_review', 'demoted'], description: '可选溯源状态（仅 edit 时用于复核后恢复 grounded 或显式降权）。' },
        source_seq: { type: 'integer', description: '可选：本会话本轮用户原话 seq；省略时自动解析当前回合最新合格用户输入。' },
      }, output,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'growth')
        const rawRecord: Record<string, unknown> = { ...rawArgs }
        const canonicalKeys = [
          'action', 'id', 'text', 'weight', 'pinned', 'enabled', 'layer', 'stream',
          'parent_id', 'evidence_memory_ids', 'evidence_status', 'source_seq',
        ]
        assertNoUnknownCompanionKeys(
          rawRecord,
          new Set([...canonicalKeys, 'parentId', 'evidenceMemoryIds', 'evidenceStatus', 'sourceSeq']),
          canonicalKeys,
          'growth',
        )
        const parentIdRaw = readCompanionStringAlias(rawRecord, 'parent_id', 'parentId', 'growth')
        const evidenceMemoryIds = readCompanionStringArrayAlias(rawRecord, 'evidence_memory_ids', 'evidenceMemoryIds', 'growth')
        const evidenceStatusRaw = readCompanionStringAlias(rawRecord, 'evidence_status', 'evidenceStatus', 'growth')
        let evidenceStatus: 'grounded' | 'needs_review' | 'demoted' | undefined
        if (evidenceStatusRaw !== undefined) {
          if (evidenceStatusRaw === 'grounded' || evidenceStatusRaw === 'needs_review' || evidenceStatusRaw === 'demoted') {
            evidenceStatus = evidenceStatusRaw
          } else {
            throw new ToolArgsError(['companion growth: evidence_status 必须为 grounded / needs_review / demoted'])
          }
        }
        const sourceSeq = readCompanionIntAlias(rawRecord, 'source_seq', 'sourceSeq', 'growth')
        const args = {
          ...rawArgs,
          parent_id: parentIdRaw,
          evidence_memory_ids: evidenceMemoryIds,
          evidence_status: evidenceStatus,
          source_seq: sourceSeq,
        }
        if (readMemorySessionLens(owner, agent.session.id) === 'incognito') {
          return {
            result: JSON.stringify({
              blocked: true,
              reason: 'incognito',
              message: 'companion: 当前会话处于无痕模式，暂停读取或修改跨会话全局模拟成长。',
              growthEnabled: store.persona().growthEnabled,
              growth: [],
            }),
          }
        }
        const evidence = await inspectCompanionSession(agent, signal,
          events => origin(agent, events, signal, args.action, args.source_seq, exec.rootCallId, generation))
        const source = evidence.source
        if (args.action !== 'remove') {
          const text = args.text ?? store.persona().growth.find(row => row.id === args.id)?.text ?? ''
          checkGrowthRetention(evidence.texts, text)
        }
        let result: object = {}
        let committedGrowth = false
        const commonGrowth = {
          weight: args.weight, pinned: args.pinned, enabled: args.enabled,
          layer: args.layer, stream: args.stream, evidenceMemoryIds: args.evidence_memory_ids,
        }
        if (args.action === 'add') {
          if (args.text === undefined) throw new ToolArgsError(['companion: 添加模拟附录需要正文。'])
          if (args.evidence_status !== undefined) {
            throw new ToolArgsError(['companion: evidence_status 仅在 action="edit" 时可用，新增时请省略。'])
          }
          if (
            evidence.record !== undefined
            && (Object.values(commonGrowth).some(v => v !== undefined) || args.parent_id !== undefined)
          ) {
            throw new ToolArgsError(['companion: 设置页演化仅提交成长正文。'])
          }
          const text = evidence.record === undefined ? args.text : growthCandidate(args.text)
          const parentId = args.parent_id !== undefined && args.parent_id.trim().length > 0
            ? args.parent_id as GrowthId
            : undefined
          const saved = await store.addGrowth({
            text, source, ...pickDefined({ ...commonGrowth, parentId }),
          }, signal, evidence.record !== undefined)
          evidence.record?.({ id: saved.id, source, sourceSeq: evidence.sourceSeq, revision: saved.revision, retained: saved.retained })
          committedGrowth = saved.retained
          result = saved
        } else {
          if (args.id === undefined || args.id.length === 0) throw new ToolArgsError(['companion: 编辑/撤销需要条目身份。'])
          if (args.action === 'remove') await store.removeGrowth(args.id as GrowthId, signal)
          else {
            const parentId = args.parent_id === undefined
              ? undefined
              : args.parent_id.trim().length === 0 ? null : args.parent_id as GrowthId
            const change: GrowthUpdate = {
              source,
              ...pickDefined({ ...commonGrowth, text: args.text, parentId, evidenceStatus: args.evidence_status }),
            }
            await store.editGrowth(args.id as GrowthId, change, signal)
          }
          committedGrowth = true
        }
        publish()
        if (committedGrowth) onUpdated('growth')
        return { result: JSON.stringify({ ...result, growthEnabled: store.persona().growthEnabled, growth: store.persona().growth }) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_mood', description: '由根会话改变搭子全局模拟心情，跨会话与重启保留并按时间回落；不推断用户情绪，不写事实记忆。',
      parameters: {
        label: { type: 'string', description: '当前模拟状态的简短描述（<= 128 UTF-8 字节）。' },
        reason: { type: 'string', required: true, description: '此次表达变化的真实任务来源（<= 256 UTF-8 字节），不冒充用户事实。' },
        energy_delta: { type: 'number', description: '活力变化量，取值范围 [-1, 1]（常规步长 ±0.05 至 ±0.2，非 0–100 百分制）。' },
        warmth_delta: { type: 'number', description: '亲和变化量，取值范围 [-1, 1]（常规步长 ±0.05 至 ±0.2，非 0–100 百分制）。' },
        calm_delta: { type: 'number', description: '平稳变化量，取值范围 [-1, 1]（常规步长 ±0.05 至 ±0.2，非 0–100 百分制）。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'mood')
        const rawRecord: Record<string, unknown> = { ...args }
        const canonicalKeys = ['label', 'reason', 'energy_delta', 'warmth_delta', 'calm_delta']
        assertNoUnknownCompanionKeys(
          rawRecord,
          new Set([...canonicalKeys, 'energyDelta', 'warmthDelta', 'calmDelta']),
          canonicalKeys,
          'mood',
        )
        const energy = readCompanionNumberAlias(rawRecord, 'energy_delta', 'energyDelta', 'mood')
        const warmth = readCompanionNumberAlias(rawRecord, 'warmth_delta', 'warmthDelta', 'mood')
        const calm = readCompanionNumberAlias(rawRecord, 'calm_delta', 'calmDelta', 'mood')
        const moodDeltaHint = '常规步长 ±0.05 至 ±0.2，非 0–100 百分制'
        assertFloatRange(energy, -1, 1, 'mood', 'energy_delta', moodDeltaHint)
        assertFloatRange(warmth, -1, 1, 'mood', 'warmth_delta', moodDeltaHint)
        assertFloatRange(calm, -1, 1, 'mood', 'calm_delta', moodDeltaHint)
        await store.setMood(agent.session.id, {
          ...pickDefined({ label: args.label }), reason: args.reason,
          deltas: pickDefined({ energy, warmth, calm }),
        }, signal)
        publish()
        onUpdated('mood')
        return { result: JSON.stringify(store.snapshot(agent.session.id).mood) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_vitals',
      description: '显式改变搭子自己的模拟生理，跨会话和重启保留并按时间结算。边界：记录搭子自己吃饭/喝水/睡眠/熬夜的生理节律事件用本工具；查看或互动模拟身体/周期/递质状态（get/comfort/annoy/calm/reroll）改用 avenlo_companion_body。只接受搭子自己的吃饭、喝水、睡过或熬夜事件及有界增量；用户说吃饭、喝茶、困了或健康陈述不代表搭子事件。不推断用户身体或健康事实，不写记忆，不改心情，不影响任务权限、回复完整性或响应时机。',
      parameters: {
        event: { type: 'string', required: true, enum: ['ate', 'drank', 'slept', 'stayed_up'], description: '搭子自己的模拟生理事件：ate 吃饭 / drank 喝水 / slept 睡过 / stayed_up 熬夜。' },
        delta: { type: 'object', additionalProperties: false, description: '可选额外增量，各字段均须在 [-0.25, 0.25] 内。', properties: {
          hunger: { type: 'number', description: '额外饥饿变化，-0.25至0.25；超界在执行前拒绝。' },
          thirst: { type: 'number', description: '额外口渴变化，-0.25至0.25；超界在执行前拒绝。' },
          sleepiness: { type: 'number', description: '额外困倦变化，-0.25至0.25；超界在执行前拒绝。' },
        } },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'vitals')
        assertNoUnknownCompanionKeys({ ...args }, new Set(['event', 'delta']), ['event', 'delta'], 'vitals')
        await store.setVitals(agent.session.id, { event: args.event, ...pickDefined({ delta: args.delta }) }, signal)
        publish()
        return { result: JSON.stringify(store.snapshot(agent.session.id).vitals) }
      },
    }),
    defineTool({
      name: 'avenlo_companion_posture', description: '仅改本会话临时表达姿态，例如严肃、简洁；永久改人设/称呼/风格改用 avenlo_companion_profile_set，不改全局人设或心情。',
      parameters: {
        label: { type: 'string', required: true, description: '本会话临时表达姿态标签（非空，<= 128 UTF-8 字节，不含控制字符），如“严肃”“简洁”。' },
        constraints: { type: 'array', items: { type: 'string' }, description: '可选临时表达约束列表（最多 8 条，每条非空且 <= 256 UTF-8 字节，不含控制字符）。' },
      }, output,
      async execute(args, exec) {
        const signal = control(exec.agent, exec.signal)
        assertNotInPlanMode(owner, agent, 'posture')
        assertNoUnknownCompanionKeys({ ...args }, new Set(['label', 'constraints']), ['label', 'constraints'], 'posture')
        assertUtf8Bytes(args.label, 128, 'posture', 'label')
        if (hasAsciiControlChar(args.label)) {
          throw new ToolArgsError(['companion posture: label 不能包含控制字符'])
        }
        if (args.constraints !== undefined) {
          if (args.constraints.length > 8) {
            throw new ToolArgsError(['companion posture: constraints 最多 8 条'])
          }
          for (const [idx, constraint] of args.constraints.entries()) {
            assertUtf8Bytes(constraint, 256, 'posture', `constraints[${idx}]`)
            if (hasAsciiControlChar(constraint)) {
              throw new ToolArgsError([`companion posture: constraints[${idx}] 不能包含控制字符`])
            }
          }
        }
        await store.setPosture(agent.session.id, { label: args.label, ...pickDefined({ constraints: args.constraints }) }, signal)
        publish()
        return { result: JSON.stringify(store.snapshot(agent.session.id).posture) }
      },
    }),
  ]
  for (const definition of definitions) {
    owner.effect(() => owner.tools.register(definition))
  }
  if (isLiveRootAgent(owner, agent)) {
    owner.effect(() => registerLifestyleTools(owner, agent, store, publish, lifetime, generation))
    owner.effect(() => registerPersonalTodoTool(
      owner,
      agent,
      lifetime,
      store.coreDb(),
      () => getOptionalService(owner, 'avenloPetTodos'),
    ))
  }
}
