/** Session 之外的当前状态真源；只通过官方 required context 投影给逻辑模型。 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { deepFreeze, snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { DomainHandle, DomainOptions, DomainScope, PluginStateApi } from './types.ts'
import { MODEL_CONTEXT } from './model.ts'
export type { DomainHandle, DomainOptions, DomainScope, PluginStateApi } from './types.ts'
declare module '@deepseek-ai/cordis' { interface Context { pluginState: PluginStateApi } }

/** 单域条目的绝对上限；注册方只能采用此上限或更低上限。 */
export const MAX_DOMAIN_BYTES = 16_384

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
  private readonly live: { readonly domains: Map<string, Registration>; readonly provider: Fiber }

  constructor(ctx: Context) {
    super(ctx, 'pluginState')
    this.live = { domains: new Map(), provider: ctx.fiber }
    ctx.effect(() => () => { this.live.domains.clear() }, 'current plugin state')
    ctx.systemPrompt.context({
      name: 'plugin-state:current',
      order: 220,
      required: true,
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
    if (owner.uid === null || this.live.provider.uid === null) throw new Error('plugin-state: owner or provider disposed')
    if (typeof domain !== 'string' || domain.trim().length === 0 || Buffer.byteLength(domain) > 128) {
      throw new TypeError('plugin-state: domain must contain 1 to 128 UTF-8 bytes')
    }
    const scope: DomainScope = options.scope ?? { kind: 'global' }
    if (scope.kind === 'session') {
      if (typeof scope.id !== 'string' || scope.id.length === 0) throw new TypeError('plugin-state: invalid scope')
    } else if ((scope as { readonly kind: string }).kind !== 'global') {
      throw new TypeError('plugin-state: invalid scope')
    }
    if (options.inheritToSubagents !== undefined && typeof options.inheritToSubagents !== 'boolean') {
      throw new TypeError('plugin-state: inheritToSubagents must be a boolean')
    }
    if (scope.kind === 'global' && options.inheritToSubagents !== undefined) {
      throw new TypeError('plugin-state: inheritToSubagents is only valid for session scope')
    }
    if (options.rootsOnly !== undefined && typeof options.rootsOnly !== 'boolean') {
      throw new TypeError('plugin-state: rootsOnly must be a boolean')
    }
    if (scope.kind !== 'global' && options.rootsOnly !== undefined) {
      throw new TypeError('plugin-state: rootsOnly is only valid for global scope')
    }
    const inheritToSubagents = scope.kind === 'session' ? (options.inheritToSubagents ?? false) : false
    const rootsOnly = scope.kind === 'global' ? (options.rootsOnly ?? false) : false
    const maxBytes = options.maxBytes ?? MAX_DOMAIN_BYTES
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_DOMAIN_BYTES) {
      throw new RangeError(`plugin-state: maxBytes must be between 1 and ${MAX_DOMAIN_BYTES}`)
    }
    const key = JSON.stringify([domain, scope.kind === 'global' ? null : scope.id])
    const domains = this.live.domains
    const existing = domains.get(key)
    if (existing !== undefined) {
      if (existing.owner !== owner) throw new Error('plugin-state: domain and scope already owned by another fiber')
      if (existing.maxBytes !== maxBytes) throw new Error('plugin-state: registered byte limit cannot change')
      if (existing.inheritToSubagents !== inheritToSubagents) {
        throw new Error('plugin-state: registered subagent inheritance cannot change')
      }
      if (existing.rootsOnly !== rootsOnly) {
        throw new Error('plugin-state: registered rootsOnly policy cannot change')
      }
      return existing.handle
    }
    const fixedScope = Object.freeze(scope.kind === 'global' ? { kind: 'global' as const } : { kind: 'session' as const, id: scope.id })
    const assertLive = () => {
      if (owner.uid === null || domains.get(key) !== registration) throw new Error('plugin-state: domain handle disposed')
    }
    const handle: DomainHandle = Object.freeze({
      write(value: JsonValue) {
        assertLive()
        const snapshot = snapshotJsonValue(value)
        if (snapshot === undefined) throw new TypeError('plugin-state: value must be lossless JSON')
        const bytes = Buffer.byteLength(JSON.stringify({ domain, scope: fixedScope, value: snapshot }))
        if (bytes > maxBytes) throw new RangeError(`plugin-state: domain exceeds ${maxBytes} bytes (${bytes})`)
        registration.value = deepFreeze(snapshot)
      },
      read() { assertLive(); return registration.value },
      clear() { assertLive(); registration.value = undefined },
    })
    const registration: Registration = {
      owner, domain, scope: fixedScope, maxBytes, inheritToSubagents, rootsOnly, handle, value: undefined,
    }
    this.ctx.effect(() => {
      domains.set(key, registration)
      return () => { if (domains.get(key) === registration) domains.delete(key) }
    }, `plugin state ${domain}`)
    return handle
  }

  /** 内核 provider 专用完整视图；不在 Context.pluginState 的公开 API 中。 */
  [MODEL_CONTEXT](agent: Agent): string {
    const ancestorIds = this.resolveAncestorSessionIds(agent)
    const isSubagent = ancestorIds.size > 0 || agent.session.header.origin === 'subagent'
    const entries = [...this.live.domains.entries()]
      .filter(([, entry]) => entry.value !== undefined && (
        entry.scope.kind === 'global'
          ? (!entry.rootsOnly || !isSubagent)
          : (entry.scope.id === agent.id || (entry.inheritToSubagents && ancestorIds.has(entry.scope.id)))
      ))
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([, { domain, scope, value }]) => ({ domain, scope, value }))
    if (entries.length === 0) return ''
    return `<current_plugin_state>\n${JSON.stringify(entries)}\n</current_plugin_state>`
  }

  /** 仅沿运行时所有权或 subagent 血缘收集祖先会话 ID（不含 agent 自身）；非 subagent 根与已访问节点停止上溯。 */
  private resolveAncestorSessionIds(agent: Agent): Set<SessionId> {
    const visited = new Set<SessionId>()
    const ancestorIds = new Set<SessionId>()
    const agents = this.ctx.get('agents')
    const sessions = this.ctx.get('sessions')

    let curId: SessionId = agent.id
    let curAgent: Agent | undefined = agent
    while (!visited.has(curId)) {
      visited.add(curId)
      if (curId !== agent.id) ancestorIds.add(curId)

      const current: Agent | undefined = curAgent
      const owner: Agent | undefined = agents !== undefined && current !== undefined && agents.get(current.id) === current
        ? agents.list().find(candidate => agents.isOwnedBy(current.id, candidate))
        : undefined
      if (owner !== undefined) {
        curAgent = owner
        curId = owner.id
        continue
      }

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
