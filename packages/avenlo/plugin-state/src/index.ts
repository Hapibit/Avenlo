/** Session 之外的当前状态真源；通过官方可选 runtime-context 投影给逻辑模型。 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { deepFreeze, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { DomainHandle, DomainOptions, DomainScope, PluginStateApi } from './types.ts'
import { MODEL_CONTEXT } from './model.ts'
import { subscribeAvenloMemoryChanged, subscribeAvenloMemoryUpdated } from './avenlo-events.ts'
export type { DomainHandle, DomainOptions, DomainScope, PluginStateApi } from './types.ts'
export type {
  AvenloCompanionUpdatedKind,
  AvenloMemoryChangedEvent,
  AvenloMemoryUpdatedEvent,
  AvenloSkydiveDispatchTimings,
  AvenloSkydiveInputAckEvent,
  AvenloSkydiveTraceEvent,
  AvenloSkydiveTraceStage,
} from './avenlo-events.ts'
declare module '@deepseek-ai/cordis' { interface Context { pluginState: PluginStateApi } }

/** `plugin-state:current` 在 `systemPrompt.context()` 中的统一排序权重。 */
const PLUGIN_STATE_CURRENT_CONTEXT_ORDER = 225

/** 单域条目的绝对上限；注册方只能采用此上限或更低上限。 */
const MAX_DOMAIN_BYTES = 16_384

/** 仅在 `chat` preset 中投影给逻辑模型的伴侣状态域标识。 */
const COMPANION_DOMAIN = 'avenlo-companion'

/** 根会话共享的空祖先 ID 集合，避免每次 MODEL_CONTEXT 调用分配新 Set。 */
const EMPTY_SESSION_IDS: ReadonlySet<SessionId> = new Set()

/** 判断运行期传入值是否为非空非数组的普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 将运行期传入的作用域值收窄为合法的 {@link DomainScope}，避免类型断言。 */
function isDomainScope(value: unknown): value is DomainScope {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false
  if (value.kind === 'global') return true
  return value.kind === 'session' && 'id' in value && typeof value.id === 'string' && value.id.length > 0
}

interface Registration {
  readonly owner: Fiber
  readonly domain: string
  readonly scope: DomainScope
  readonly maxBytes: number
  readonly inheritToSubagents: boolean
  readonly rootsOnly: boolean
  readonly handle: DomainHandle
  value: JsonValue | undefined
}

/** 各域按注册 fiber 归属；卸载移除当前值和所有权，不保留历史。 */
export class PluginState extends Service implements PluginStateApi {
  static inject = ['systemPrompt']
  /** `plugin-state:current` 在 `systemPrompt.context()` 中的统一排序权重。 */
  static readonly CURRENT_CONTEXT_ORDER = PLUGIN_STATE_CURRENT_CONTEXT_ORDER
  /** 单域条目的绝对字节上限。 */
  static readonly MAX_DOMAIN_BYTES = MAX_DOMAIN_BYTES
  /** 订阅 `'avenlo/memory-changed'` 事件并按运行时类型守卫过滤负载。 */
  static readonly subscribeAvenloMemoryChanged = subscribeAvenloMemoryChanged
  /** 订阅 `'avenlo/memory-updated'` 事件并按运行时类型守卫过滤负载。 */
  static readonly subscribeAvenloMemoryUpdated = subscribeAvenloMemoryUpdated
  private readonly live: { readonly domains: Map<string, Registration>; readonly provider: Fiber }

  constructor(ctx: Context) {
    super(ctx, 'pluginState')
    this.live = { domains: new Map(), provider: ctx.fiber }
    ctx.effect(() => () => { this.live.domains.clear() }, 'current plugin state')
    ctx.systemPrompt.context({
      name: 'plugin-state:current',
      order: PLUGIN_STATE_CURRENT_CONTEXT_ORDER,
      interpolate: false,
      text: context => context.agent === undefined ? '' : this[MODEL_CONTEXT](context.agent),
    })
  }

  /**
   * 将域和作用域绑定到调用方 fiber；重复注册本域返回原句柄。
   * @param domain - 非空域标识，不作为插件名字或权限声明解释。
   * @param options - 作用域及整个域条目的字节上限，默认全局、16 KiB。
   * @throws 第二个 fiber 已拥有同域同作用域、选项不合法或原所有者已卸载时拒绝。
   * @returns 只能操作本域的冻结句柄；所有者卸载后句柄失效。
   */
  register(domain: string, options: DomainOptions = {}): DomainHandle {
    const owner = this.ctx.fiber
    if (owner.uid === null || this.live.provider.uid === null) {
      throw /* plain-error: lifecycle misuse on disposed fiber */ new Error('plugin-state: owner or provider disposed')
    }
    if (typeof domain !== 'string') {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: domain must contain 1 to 128 UTF-8 bytes')
    }
    const normalizedDomain = domain.trim()
    if (normalizedDomain.length === 0 || Buffer.byteLength(normalizedDomain) > 128) {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: domain must contain 1 to 128 UTF-8 bytes')
    }
    const rawOptions: unknown = options
    if (!isPlainObject(rawOptions)) {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: options must be a plain object')
    }
    const rawScope: unknown = options.scope ?? { kind: 'global' }
    if (!isDomainScope(rawScope)) {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: invalid scope')
    }
    const scope = rawScope
    if (options.inheritToSubagents !== undefined && typeof options.inheritToSubagents !== 'boolean') {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: inheritToSubagents must be a boolean')
    }
    if (scope.kind === 'global' && options.inheritToSubagents !== undefined) {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: inheritToSubagents is only valid for session scope')
    }
    if (options.rootsOnly !== undefined && typeof options.rootsOnly !== 'boolean') {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: rootsOnly must be a boolean')
    }
    if (scope.kind !== 'global' && options.rootsOnly !== undefined) {
      throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: rootsOnly is only valid for global scope')
    }
    const inheritToSubagents = scope.kind === 'session' ? (options.inheritToSubagents ?? false) : false
    const rootsOnly = scope.kind === 'global' ? (options.rootsOnly ?? false) : false
    const maxBytes = options.maxBytes ?? MAX_DOMAIN_BYTES
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_DOMAIN_BYTES) {
      throw /* plain-error: invalid range contract */ new RangeError(`plugin-state: maxBytes must be between 1 and ${MAX_DOMAIN_BYTES}`)
    }
    const key = JSON.stringify([normalizedDomain, scope.kind === 'global' ? null : scope.id])
    const domains = this.live.domains
    const existing = domains.get(key)
    if (existing !== undefined) {
      if (existing.owner !== owner) {
        throw /* plain-error: ownership invariant violation */ new Error('plugin-state: domain and scope already owned by another fiber')
      }
      if (existing.maxBytes !== maxBytes) {
        throw /* plain-error: immutable registration contract */ new Error('plugin-state: registered byte limit cannot change')
      }
      if (existing.inheritToSubagents !== inheritToSubagents) {
        throw /* plain-error: immutable registration contract */ new Error('plugin-state: registered subagent inheritance cannot change')
      }
      if (existing.rootsOnly !== rootsOnly) {
        throw /* plain-error: immutable registration contract */ new Error('plugin-state: registered rootsOnly policy cannot change')
      }
      return existing.handle
    }
    const fixedScope = Object.freeze(scope.kind === 'global' ? { kind: 'global' as const } : { kind: 'session' as const, id: scope.id })
    const assertLive = () => {
      if (owner.uid === null || domains.get(key) !== registration) {
        throw /* plain-error: lifecycle misuse on disposed handle */ new Error('plugin-state: domain handle disposed')
      }
    }
    const handle: DomainHandle = Object.freeze({
      write(value: JsonValue) {
        assertLive()
        const snapshot = snapshotJsonValue(value)
        if (snapshot === undefined) {
          throw /* plain-error: invalid argument contract */ new TypeError('plugin-state: value must be lossless JSON')
        }
        const bytes = Buffer.byteLength(JSON.stringify({ domain: normalizedDomain, scope: fixedScope, value: snapshot }))
        if (bytes > maxBytes) {
          throw /* plain-error: payload exceeds byte limit */ new RangeError(`plugin-state: domain exceeds ${maxBytes} bytes (${bytes})`)
        }
        registration.value = deepFreeze(snapshot)
      },
      read() { assertLive(); return registration.value },
      clear() { assertLive(); registration.value = undefined },
    })
    const registration: Registration = {
      owner, domain: normalizedDomain, scope: fixedScope, maxBytes, inheritToSubagents, rootsOnly, handle, value: undefined,
    }
    this.ctx.effect(() => {
      domains.set(key, registration)
      return () => { if (domains.get(key) === registration) domains.delete(key) }
    }, `plugin state ${normalizedDomain}`)
    return handle
  }

  /** 内核 provider 专用完整视图；不在 Context.pluginState 的公开 API 中。 */
  [MODEL_CONTEXT](agent: Agent): string {
    const ancestorIds = this.resolveAncestorSessionIds(agent)
    const isSubagent = agent.session.header.origin === 'subagent'
    const isCompanionPreset = agent.session.header.agentPreset === 'chat'
      || agent.session.header.agentPreset === 'super-agent'
      || agent.session.header.agentPreset === 'study-scaffold'
      || agent.session.header.agentPreset === 'study-socratic'
    const entries = [...this.live.domains.entries()]
      .filter(([, entry]) => entry.value !== undefined
        && (isCompanionPreset || entry.domain !== COMPANION_DOMAIN)
        && (entry.scope.kind === 'global'
          ? (!entry.rootsOnly || !isSubagent)
          : (entry.scope.id === agent.id || (entry.inheritToSubagents && ancestorIds.has(entry.scope.id)))))
      .sort(([left], [right]) => {
        if (left < right) return -1
        if (left > right) return 1
        return 0
      })
      .map(([, { domain, scope, value }]) => ({ domain, scope, value }))
    if (entries.length === 0) return ''
    const serialized = JSON.stringify(entries).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
    return `<current_plugin_state>\n${serialized}\n</current_plugin_state>`
  }

  /** 仅沿 subagent 会话头血缘收集祖先会话 ID（不含 agent 自身）；非 subagent 根与已访问节点停止上溯。 */
  private resolveAncestorSessionIds(agent: Agent): ReadonlySet<SessionId> {
    if (agent.session.header.origin !== 'subagent') return EMPTY_SESSION_IDS
    const visited = new Set<SessionId>()
    const ancestorIds = new Set<SessionId>()
    const agents = this.ctx.get('agents')
    const sessions = this.ctx.get('sessions')

    let curId: SessionId = agent.id
    let curAgent: Agent | undefined = agent
    while (!visited.has(curId)) {
      visited.add(curId)
      if (curId !== agent.id) ancestorIds.add(curId)

      const header = curAgent?.session.header ?? sessions?.get(curId)?.header
      if (header?.origin === 'subagent' && header.parentSession !== undefined) {
        curId = header.parentSession
        curAgent = agents?.get(curId)
        continue
      }
      break
    }
    return ancestorIds
  }
}
export default PluginState
