/**
 * 超级 Agent 运行时治理基础设施：
 * 1. 子代理角色工具隔离（屏蔽桌面伴侣/桌宠/QQ/微件/语音工具，保留记忆提案与编程工具，对根会话零影响）；
 * 2. 跨子代理共享输出 Token 预算池接线与 `avenloOutputBudget` 服务注册；
 * 3. 每会话真实 `cacheReadTokens` 加权 KV-Cache 命中率遥测接线。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { SessionLogOffset, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRestriction } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_MAX_KV_CACHE_TELEMETRY_SESSIONS,
  KvCacheTelemetry,
  type KvCacheHitRateStatus,
  type KvCacheTelemetryOptions,
  type SessionKvCacheStats,
} from './kv-cache-telemetry.ts'
import {
  MAX_OUTPUT_BUDGET_TOKENS,
  MIN_OUTPUT_BUDGET_TOKENS,
  OUTPUT_BUDGET_EXCEEDED_CODE,
  OutputBudgetExceededError,
  OutputBudgetPoolManager,
  extractOutputBudgetDirectiveFromMessages,
  parseOutputBudgetDirective,
  type BudgetSessionLike,
  type OutputBudgetChangeEvent,
  type OutputBudgetListener,
  type OutputBudgetPoolManagerOptions,
  type OutputBudgetPoolSnapshot,
  type OutputBudgetService,
} from './output-budget-pool.ts'
import { isRecord } from './shared.ts'

export {
  DEFAULT_MAX_KV_CACHE_TELEMETRY_SESSIONS,
  KvCacheTelemetry,
  MAX_OUTPUT_BUDGET_TOKENS,
  MIN_OUTPUT_BUDGET_TOKENS,
  OUTPUT_BUDGET_EXCEEDED_CODE,
  OutputBudgetExceededError,
  OutputBudgetPoolManager,
  extractOutputBudgetDirectiveFromMessages,
  parseOutputBudgetDirective,
}
export type {
  BudgetSessionLike,
  KvCacheHitRateStatus,
  KvCacheTelemetryOptions,
  OutputBudgetChangeEvent,
  OutputBudgetListener,
  OutputBudgetPoolManagerOptions,
  OutputBudgetPoolSnapshot,
  OutputBudgetService,
  SessionKvCacheStats,
}

/**
 * 子代理不允许继承的桌面伴侣/桌宠/QQ/解释微件/语音挂断工具清单。
 * 故意保留 `avenlo_memory_propose` 与全部编码/文件/搜索/网页/终端/子代理/工作流工具。
 */
export const SUBAGENT_NON_DELEGATED_TOOLS = [
  'avenlo_companion_get',
  'avenlo_companion_profile_set',
  'avenlo_companion_growth',
  'avenlo_companion_life',
  'avenlo_companion_vitals',
  'avenlo_companion_body',
  'avenlo_companion_posture',
  'avenlo_companion_mood',
  'avenlo_companion_todo',
  'avenlo_pet_get',
  'avenlo_pet_catalog',
  'avenlo_pet_action',
  'avenlo_pet_stop',
  'avenlo_pet_speak',
  'avenlo_qq_list_contacts',
  'avenlo_qq_send',
  'avenlo_explain_widget',
  'avenlo_voice_hangup',
] as const

interface ScopedToolRestrictPort {
  restrict(filter: ToolRestriction): () => void
  get?(name: string, scope?: object): ToolDefinition | undefined
}

interface SubagentProviderLookupPort {
  getProvider(name: string): { readonly inheritsParentContext?: unknown } | undefined
}

interface SubagentToolBinding {
  readonly disposers: (() => void)[]
  readonly denied: Set<string>
  /** 已确认非全局/不可被 `tools.restrict` 限制的工具名，避免 `tools/change` 重复抛错。 */
  readonly nonRestrictable: Set<string>
}

/**
 * 判断指定 Agent 是否为非根子代理（`origin === 'subagent'`）。
 * @param agent - 待判定的 Agent 实例或 `undefined`。
 * @returns 属于子代理时返回 `true`，否则返回 `false`。
 */
export function isSubagentAgent(agent: Pick<Agent, 'session'> | undefined): boolean {
  return agent?.session.header.origin === 'subagent'
}

function isSubagentProviderLookupPort(value: unknown): value is SubagentProviderLookupPort {
  return isRecord(value) && typeof value['getProvider'] === 'function'
}

function readSubagentProviderLookupPort(ctx: unknown): SubagentProviderLookupPort | undefined {
  if (!isRecord(ctx)) return undefined
  const getter = ctx['get']
  if (typeof getter === 'function') {
    const service: unknown = (getter as (name: string) => unknown).call(ctx, 'subagents')
    if (isSubagentProviderLookupPort(service)) return service
  }
  const direct: unknown = ctx['subagents']
  return isSubagentProviderLookupPort(direct) ? direct : undefined
}

function readDescriptorProviderFromEvent(
  session: { readonly inheritedEventCount?: number },
  event: SessionEvent,
): string | undefined {
  if ((event.type as string) !== 'subagent/descriptor') return undefined
  if (session.inheritedEventCount !== undefined && event.seq < session.inheritedEventCount) return undefined
  const data: unknown = event.data
  if (isRecord(data) && typeof data['provider'] === 'string') return data['provider']
  return undefined
}

async function readPersistedDescriptorProvider(session: Agent['session']): Promise<string | undefined> {
  const start = session.inheritedEventCount
  const end = SessionLogOffset(Math.min(session.seq, start + 16))
  for (const event of await session.readEvents(start, end)) {
    const provider = readDescriptorProviderFromEvent(session, event)
    if (provider !== undefined) return provider
  }
  return undefined
}

/**
 * 判断子代理是否继承父会话上下文，用于避免治理层改动其工具目录。
 * @param agent - 待判定的 Agent 实例或 `undefined`。
 * @param hostCtx - 可选宿主 Cordis 上下文，用于回退查询 `subagents` 提供方注册表。
 * @param observedProvider - 自有 `subagent/descriptor` 中的提供方名称。缺省时仅由会话种子判定。
 * @returns 属于分叉子代理时返回 `true`，否则返回 `false`。
 */
export function isForkedSubagent(
  agent: (Pick<Agent, 'session'> & { readonly ctx?: unknown }) | undefined,
  hostCtx?: Context,
  observedProvider?: string,
): boolean {
  if (!isSubagentAgent(agent) || agent === undefined) return false
  if (agent.session.header.isSeeded) return true
  if (observedProvider === undefined) return false
  const subagents = readSubagentProviderLookupPort(agent.ctx) ?? readSubagentProviderLookupPort(hostCtx)
  return subagents?.getProvider(observedProvider)?.inheritsParentContext === true
}

function isScopedToolRestrictPort(value: unknown): value is ScopedToolRestrictPort {
  return isRecord(value) && typeof value['restrict'] === 'function'
}

function readToolRestrictPort(agent: Agent): ScopedToolRestrictPort | undefined {
  const agentCtx: unknown = agent.ctx
  if (!isRecord(agentCtx)) return undefined
  const tools: unknown = agentCtx['tools']
  return isScopedToolRestrictPort(tools) ? tools : undefined
}

/**
 * 子代理角色工具隔离器：
 * 仅作用于全新派生的非分叉子代理（`origin === 'subagent'` 且非 `isForkedSubagent`），
 * 通过 `agent.ctx.tools.restrict({ deny })` 屏蔽伴侣/桌宠/QQ/微件/语音工具；
 * 分叉子代理（`inheritsParentContext === true` / `isSeeded === true`）保留完整父工具集以确保 KV-Cache 前缀命中；
 * 并在 `agent/disposed` 或卸载时彻底清理全部 disposer。
 */
export class SubagentToolIsolation {
  private readonly bindings = new Map<Agent, SubagentToolBinding>()
  private readonly descriptorProviders = new Map<SessionId, string>()
  private syncing = false
  private disposed = false
  private readonly ctx: Context | undefined
  private readonly onDebug: ((message: string, error: unknown) => void) | undefined

  constructor(options: {
    readonly ctx?: Context
    readonly onDebug?: (message: string, error: unknown) => void
  } = {}) {
    this.ctx = options.ctx
    this.onDebug = options.onDebug
  }

  /**
   * 监听子会话自身追加的 `subagent/descriptor` 事件以记录提供方名（覆盖首轮无历史分叉）。
   * 若对应 Agent 已存在隔离绑定且提供方属于上下文继承型分叉，则立即解除隔离以恢复父工具集一致性。
   * @param session - 追加事件的目标会话摘要（含会话 ID 与继承前缀长度）。
   * @param event - 本次追加的会话事件。
   */
  observeSessionEvent(
    session: { readonly id: SessionId; readonly inheritedEventCount?: number },
    event: SessionEvent,
  ): void {
    if (this.disposed) return
    const provider = readDescriptorProviderFromEvent(session, event)
    if (provider === undefined) return
    this.descriptorProviders.set(session.id, provider)
    const subagents = readSubagentProviderLookupPort(this.ctx)
    if (subagents?.getProvider(provider)?.inheritsParentContext !== true) return
    for (const agent of [...this.bindings.keys()]) {
      if (agent.session.id === session.id) this.unbindAgent(agent)
    }
  }

  /**
   * 清理已销毁会话的提供方缓存，避免内存泄漏。
   * @param sessionId - 已销毁的目标会话 ID。
   */
  forgetSession(sessionId: SessionId): void {
    this.descriptorProviders.delete(sessionId)
  }

  private isLiveAgent(agent: Agent): boolean {
    const agents = this.ctx?.get('agents') ?? agent.ctx.get('agents')
    return !this.disposed && agents?.get(agent.id) === agent
  }

  /**
   * 为单个非分叉子代理施加工具隔离。已恢复的会话从启动事件读取缺失的提供方信息。
   * @param agent - 目标 Agent 实例。
   * @returns 本次检查与工具隔离完成后的 Promise。
   */
  async applyToAgent(agent: Agent): Promise<void> {
    if (this.disposed || !isSubagentAgent(agent) || agent.session.header.isSeeded) return
    let observedProvider = this.descriptorProviders.get(agent.session.id)
    if (
      observedProvider === undefined && agent.session.seq > agent.session.inheritedEventCount
      && (readSubagentProviderLookupPort(agent.ctx) !== undefined || readSubagentProviderLookupPort(this.ctx) !== undefined)
    ) {
      let persistedProvider: string | undefined
      try {
        persistedProvider = await readPersistedDescriptorProvider(agent.session)
      } catch (error: unknown) {
        this.onDebug?.('subagent tool isolation: descriptor could not be read', error)
      }
      if (!this.isLiveAgent(agent)) return
      observedProvider = this.descriptorProviders.get(agent.session.id) ?? persistedProvider
    }
    if (isForkedSubagent(agent, this.ctx, observedProvider)) return
    const tools = readToolRestrictPort(agent)
    if (tools === undefined) return
    let binding = this.bindings.get(agent)
    if (binding === undefined) {
      binding = { disposers: [], denied: new Set(), nonRestrictable: new Set() }
      this.bindings.set(agent, binding)
    }
    this.syncBinding(agent, tools, binding)
  }

  /** 在全局或祖先工具表变更（`tools/change`）后，增量封禁新注册的非委派工具。 */
  syncAllActive(): void {
    if (this.syncing) return
    for (const [agent, binding] of [...this.bindings.entries()]) {
      const tools = readToolRestrictPort(agent)
      if (tools === undefined) continue
      this.syncBinding(agent, tools, binding)
    }
  }

  /**
   * 在 `agent/disposed` 时释放该子代理的全部 `restrict` disposer，确保零泄漏。
   * @param agent - 已销毁的 Agent 实例。
   */
  releaseAgent(agent: Agent): void {
    this.descriptorProviders.delete(agent.session.id)
    this.unbindAgent(agent)
  }

  private unbindAgent(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (binding === undefined) return
    this.bindings.delete(agent)
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch (error: unknown) {
        this.onDebug?.('companion: subagent tool restriction dispose skipped: %s', error)
      }
    }
  }

  /**
   * 获取当前已受控的子代理数量（便于资源泄漏测试校验）。
   * @returns 正在追踪工具隔离绑定的子代理数量。
   */
  trackedCount(): number {
    return this.bindings.size
  }

  /** 释放全部子代理的工具隔离绑定。 */
  dispose(): void {
    this.disposed = true
    for (const agent of [...this.bindings.keys()]) {
      this.releaseAgent(agent)
    }
    this.descriptorProviders.clear()
  }

  private syncBinding(agent: Agent, tools: ScopedToolRestrictPort, binding: SubagentToolBinding): void {
    if (this.syncing) return
    const hasLookup = typeof tools.get === 'function'
    if (!hasLookup) {
      const candidates = SUBAGENT_NON_DELEGATED_TOOLS.filter(
        name => !binding.denied.has(name) && !binding.nonRestrictable.has(name),
      )
      if (candidates.length === 0) return
      this.syncing = true
      try {
        this.applyDenyBatch(tools, binding, candidates, false)
      } finally {
        this.syncing = false
      }
      return
    }

    const globalCandidates: string[] = []
    const scopedCandidates: string[] = []
    for (const name of SUBAGENT_NON_DELEGATED_TOOLS) {
      if (binding.denied.has(name)) continue
      if (tools.get?.(name) !== undefined) {
        // 全局注册可见时解除既往非全局缓存标记并纳入批处理限制。
        binding.nonRestrictable.delete(name)
        globalCandidates.push(name)
      } else if (!binding.nonRestrictable.has(name) && tools.get?.(name, agent) !== undefined) {
        scopedCandidates.push(name)
      }
    }
    if (globalCandidates.length === 0 && scopedCandidates.length === 0) return

    this.syncing = true
    try {
      if (globalCandidates.length > 0) {
        this.applyDenyBatch(tools, binding, globalCandidates, true)
      }
      for (const name of scopedCandidates) {
        this.applySingleDeny(tools, binding, name)
      }
    } finally {
      this.syncing = false
    }
  }

  private applyDenyBatch(
    tools: ScopedToolRestrictPort,
    binding: SubagentToolBinding,
    candidates: readonly string[],
    allowPerItemFallback: boolean,
  ): void {
    try {
      const disposer = tools.restrict({ deny: candidates })
      if (typeof disposer === 'function') binding.disposers.push(disposer)
      for (const name of candidates) binding.denied.add(name)
      return
    } catch (batchError: unknown) {
      if (!allowPerItemFallback || candidates.length <= 1) {
        for (const name of candidates) binding.nonRestrictable.add(name)
        this.onDebug?.('companion: subagent tools.restrict degraded safely: %s', batchError)
        return
      }
    }
    for (const name of candidates) {
      this.applySingleDeny(tools, binding, name)
    }
  }

  private applySingleDeny(
    tools: ScopedToolRestrictPort,
    binding: SubagentToolBinding,
    name: string,
  ): void {
    try {
      const disposer = tools.restrict({ deny: [name] })
      if (typeof disposer === 'function') binding.disposers.push(disposer)
      binding.denied.add(name)
    } catch (singleError: unknown) {
      binding.nonRestrictable.add(name)
      this.onDebug?.(`companion: subagent tools.restrict skipped non-restrictable tool "${name}": %s`, singleError)
    }
  }
}

/** 超级 Agent 治理基础设施运行时句柄。 */
export interface SuperAgentGovernanceHandle {
  readonly toolIsolation: SubagentToolIsolation
  readonly outputBudget: OutputBudgetPoolManager
  readonly kvCache: KvCacheTelemetry
  dispose(): void
}

function lookupContextSession(ctx: Context, sessionId: string): BudgetSessionLike | undefined {
  const sessions = ctx.get('sessions')
  const foundSession = sessions?.get(sessionId as SessionId)
  if (foundSession !== undefined) return foundSession
  const agents = ctx.get('agents')
  return agents?.get(sessionId as SessionId)?.session
}

function isContextSessionLive(ctx: Context, sessionId: string): boolean {
  const sessions = ctx.get('sessions')
  if (sessions?.get(sessionId as SessionId) !== undefined) return true
  const agents = ctx.get('agents')
  return agents?.get(sessionId as SessionId) !== undefined
}

/**
 * 在 `avenlo-companion` 宿主上下文中安装 3 项超级 Agent 治理基础设施，并通过 `ctx.effect` 托管全生命周期清理。
 * @param ctx - `avenlo-companion` 的 Cordis 宿主上下文。
 * @returns 包含工具隔离器、输出预算池、KV-Cache 遥测与手动释放函数的运行时句柄。
 */
export function installSuperAgentGovernance(ctx: Context): SuperAgentGovernanceHandle {
  const logDebug = (message: string, error: unknown): void => {
    ctx.logger.debug(message, error)
  }
  const toolIsolation = new SubagentToolIsolation({ ctx, onDebug: logDebug })
  const outputBudget = new OutputBudgetPoolManager({
    lookupSession: sessionId => lookupContextSession(ctx, sessionId),
    isSessionLive: sessionId => isContextSessionLive(ctx, sessionId),
    onError: logDebug,
  })
  const kvCache = new KvCacheTelemetry()

  const budgetService: OutputBudgetService = {
    getSnapshot: sessionId => outputBudget.getSnapshot(sessionId),
    subscribe: listener => outputBudget.subscribe(listener),
    clearPool: rootSessionId => outputBudget.clearPool(rootSessionId),
  }
  ctx.provide('avenloOutputBudget', budgetService)

  const registerLiveAgent = async (agent: Agent): Promise<undefined> => {
    if (disposed) return
    outputBudget.attachSession(agent.session)
    await toolIsolation.applyToAgent(agent)
    return undefined
  }

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    toolIsolation.dispose()
    outputBudget.dispose()
    kvCache.clear()
  }

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => registerLiveAgent(agent), { global: true })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      toolIsolation.releaseAgent(agent)
      kvCache.reset(agent.session.id)
      outputBudget.handleSessionDisposed(agent.session.id)
    }, { global: true })
    const offSessionDisposed = ctx.on('session/disposed', (session) => {
      toolIsolation.forgetSession(session.id)
      kvCache.reset(session.id)
      outputBudget.handleSessionDisposed(session.id)
    }, { global: true })
    const offToolsChange = ctx.on('tools/change', () => {
      toolIsolation.syncAllActive()
    }, { global: true })
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      toolIsolation.observeSessionEvent(session, event)
      outputBudget.observeSessionEvent(session, event)
      kvCache.observeSessionEvent(session, event)
    }, { global: true })
    const offPreStep = ctx.on('agent/pre-step', async ({ agent, messages }, next): Promise<PreStepDecision> => {
      outputBudget.checkOrUpdateOnPreStep(agent, messages)
      return await next()
    }, { global: true })

    const initialAgents = new Set(ctx.get('agents')?.list() ?? [])
    for (const agent of initialAgents) {
      void registerLiveAgent(agent).catch((error: unknown) => { logDebug('subagent governance: registration failed', error) })
    }
    const agentsInject = ctx.inject(['agents'], async (scope) => {
      const agents = scope.agents.list().filter(agent => !initialAgents.has(agent))
      initialAgents.clear()
      await Promise.all(agents.map(registerLiveAgent))
    })

    return () => {
      offCreated()
      offDisposed()
      offSessionDisposed()
      offToolsChange()
      offSessionEvent()
      offPreStep()
      void Promise.resolve(agentsInject.dispose()).catch((error: unknown) => {
        ctx.logger.debug('companion: super-agent agents inject dispose skipped: %s', error)
      })
      dispose()
    }
  })

  return { toolIsolation, outputBudget, kvCache, dispose }
}
