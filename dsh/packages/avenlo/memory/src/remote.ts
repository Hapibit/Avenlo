/** 官方 Remote 适配器；复用原 Host 实例，不另外打开存储或调用模型。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { EvolutionIntentKind } from './decision-decoder.ts'
import { isPlainRecord, pickDefined } from './internal-helpers.ts'
import {
  BACKGROUND_REVIEW_TIMEOUT_MS, backgroundText, MAX_BACKGROUND_REVIEW_CHARS,
} from './remote-background-text.ts'
import {
  consolidateCues, isSignalAborted, MEMORY_REVIEW_INSTRUCTION, type ObserveSessionEvents,
} from './remote-ops.ts'
import { verifyLocalCardEditDiffs } from './store-policy.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import type { CreateProspectiveTriggerInput, ProspectiveTrigger } from './prospective-memory.ts'
import type {
  ConflictArbitrationAction, MemoryCardEditDiff, MemoryCardScanReport, MemoryCategory, MemoryDecision,
  MemoryDomain, MemoryDraft, MemoryDreamHygieneResult, MemoryHealthReport, MemoryId, MemoryKind,
  MemoryLedgerReport, MemoryMastery, MemoryOverview, MemoryOwnerCommand, MemoryOwnerFilter, MemoryOwnerPlan,
  MemoryOwnerQuery, MemoryOwnerResult, MemoryPetDigestItem, MemoryPreference, MemoryPreferenceUpdate, MemoryProposal,
  MemoryRecallStrategy, MemoryRecord, MemoryRevertResult, MemoryScope, MemoryView, MemoryWriteResult,
  ResolveConflictResult, SessionMemoryLens, SessionMemoryPolicy,
} from './types.ts'
import { memoryView } from './workspace.ts'
import { isLiveNonSubagentRoot, listLiveRootAgents } from './subagent-bridge.ts'
import { needsSensitiveConfirmation, defaultScope, defaultScopeKind, refuseSecrets } from './evolution.ts'
import { isPetEphemeralSession, voiceOriginSessionId } from './cues.ts'
import { refuseDeniedWrite } from './authority.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { avenloMemoryUi: MemoryUiRemote }
}

export { BACKGROUND_REVIEW_TIMEOUT_MS, MAX_BACKGROUND_REVIEW_CHARS }
export {
  CONSOLIDATE_INSTRUCTION,
  consolidateCues,
  parseConsolidatedCandidates,
  PET_CONSOLIDATE_INSTRUCTION,
  type ExtractedConsolidationCandidate,
} from './remote-ops.ts'

/** 用户记忆簿；所有查看/更正/忘记均复用原 Host 真源。 */
export class MemoryUiRemote extends TypertRemoteService {
  /**
   * 订阅本地 Owner 已提交记忆修订序号（不暴露记录内容）。
   * @param signal - 取消订阅的中止信号。
   * @returns 随每次已提交变更递增的修订序号异步流。
   */
  @Remote({ mode: 'stream' })
  watchChanges(signal: AbortSignal): AsyncIterable<number> {
    this.requireOwner()
    return this.store.watchChanges(this.ownerControl(signal))
  }

  constructor(
    ctx: Context,
    private readonly store: MemoryStore,
    private readonly host: MemoryHost,
    private readonly lifetime: AbortSignal,
    private readonly observe?: ObserveSessionEvents,
    private readonly getRecallStrategy?: () => MemoryRecallStrategy,
    private readonly trackBackgroundTask?: <T>(task: Promise<T>) => Promise<T>,
  ) {
    super(ctx, 'avenloMemoryUi', { namespace: 'avenloMemory' })
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    }
  }

  private ownerControl(signal?: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    }
    const effective = signal ?? this.ctx.invocation.signal
    const combined = AbortSignal.any([this.lifetime, effective])
    combined.throwIfAborted()
    return combined
  }

  private ownerOverlap(first: MemoryScope, second: MemoryScope): boolean {
    const workspace = first.kind === 'workspace' ? first : second.kind === 'workspace' ? second : undefined
    const session = first.kind === 'session' ? first : second.kind === 'session' ? second : undefined
    const registry = this.ctx.get('workspaceRegistry')
    if (workspace === undefined || session === undefined || registry === undefined) throw new Error('memory: 无法核对工作区成员关系。')
    const memberships = registry.list().filter(w => w.sessionIds.includes(session.sessionId))
    if (memberships.length > 1) throw new Error('memory: 当前会话具有多个工作区成员关系。')
    const target = registry.list().find(w => w.id === workspace.workspaceId)
    if (target === undefined) throw new Error('memory: 原工作区不存在，无法核对成员关系。')
    return target.sessionIds.includes(session.sessionId)
  }

  private syncStaleSafely(readOnly = false): Promise<boolean> {
    return this.store.syncIfStaleOnDisk(readOnly ? { readOnly: true } : undefined).catch((error: unknown) => {
      this.ctx.logger.debug('memory: syncIfStaleOnDisk degraded: %s', error)
      return false
    })
  }

  private control(agent: Agent, signal: AbortSignal): { combined: AbortSignal; view: MemoryView } {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    }
    const combined = AbortSignal.any([this.lifetime, signal]); combined.throwIfAborted()
    const agents = this.ctx.get('agents')
    if (!isLiveNonSubagentRoot(agents, agent)) throw new Error('memory: 请选择一个当前主会话。')
    return { combined, view: memoryView(this.ctx, agent.session.id) }
  }

  private scope(kind: MemoryScope['kind'], view: MemoryView): MemoryScope {
    if (kind === 'global') return { kind: 'global' }
    if (kind === 'session') return { kind: 'session', sessionId: view.sessionId }
    if (view.workspaceId === undefined) throw new Error('memory: 官方工作区未就绪或当前会话未加入工作区，未修改范围。')
    return { kind: 'workspace', workspaceId: view.workspaceId }
  }

  private input(agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope, expiresAt?: string): MemoryProposal {
    return {
      text, category, scope,
      source: { sessionId: agent.session.id, seqs: [], detail: '用户在记忆簿直接编辑', nature: 'reported' },
      ...pickDefined({ expiresAt: expiresAt && expiresAt !== '' ? expiresAt : undefined }),
    }
  }

  private async loadOverview(fn: () => MemoryOverview | Promise<MemoryOverview>): Promise<MemoryOverview> {
    await this.syncStaleSafely()
    return fn()
  }

  private async runHealth(signal: AbortSignal, view?: MemoryView): Promise<MemoryHealthReport> {
    await this.syncStaleSafely(true)
    signal.throwIfAborted()
    return this.store.inspectHealth(view)
  }

  private async runDream(signal: AbortSignal, view?: MemoryView): Promise<MemoryDreamHygieneResult> {
    await this.syncStaleSafely()
    signal.throwIfAborted()
    return this.store.runDreamHygiene(pickDefined({ view, signal }))
  }

  /**
   * 全局人类管理只读分页视图。
   * @param filter - 范围与状态筛选条件。
   * @param pendingPage - 待审草稿页码。
   * @param approvedPage - 已确认记忆页码。
   * @param historyPage - 历史归档页码。
   * @param evolutionPage - 演化记录页码。
   * @param signal - 取消调用的中止信号。
   * @returns 分页后的记忆簿总览数据。
   */
  @Remote
  async ownerOverview(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.ownerControl(signal)
    return this.loadOverview(() => this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage))
  }

  /**
   * 全局人类管理只读搜索视图。
   * @param filter - 范围与状态筛选条件。
   * @param pendingPage - 待审草稿页码。
   * @param approvedPage - 已确认记忆页码。
   * @param historyPage - 历史归档页码。
   * @param evolutionPage - 演化记录页码。
   * @param query - 关键词及分类筛选查询。
   * @param signal - 取消调用的中止信号。
   * @returns 匹配查询条件并分页后的记忆簿总览。
   */
  @Remote
  async ownerSearch(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number,
    evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.ownerControl(signal)
    return this.loadOverview(() => this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage, query))
  }

  /**
   * 只读核对长期账本 `memories.json` 完整性。
   * @param signal - 取消核对的中止信号。
   * @returns 长期账本完整性核对报告。
   */
  @Remote
  async verifyLedger(signal: AbortSignal): Promise<MemoryLedgerReport> {
    this.requireOwner()
    return this.store.verifyLedger(this.ownerControl(signal))
  }

  /**
   * 全局用户更新已有事实的置顶/重要度。
   * @param id - 目标记忆 ID。
   * @param update - 置顶或重要度增量更新。
   * @param expected - 并发校验期望的当前偏好（无偏好传 `null`）。
   * @param signal - 取消调用的中止信号。
   * @returns 持久化后的最新记忆偏好。
   */
  @Remote
  async setOwnerPreference(
    id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    this.requireOwner()
    return this.store.setOwnerPreference(id, update, expected, this.ownerControl(signal))
  }

  /**
   * 会话用户更新当前可见事实的置顶/重要度。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 目标记忆 ID。
   * @param update - 置顶或重要度增量更新。
   * @param expected - 并发校验期望的当前偏好（无偏好传 `null`）。
   * @param signal - 取消调用的中止信号。
   * @returns 持久化后的最新记忆偏好。
   */
  @Remote
  async setSessionPreference(
    agent: Agent, id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    this.requireOwner()
    const { combined, view } = this.control(agent, this.ownerControl(signal))
    return this.store.setOwnerPreference(id, update, expected, combined, view)
  }

  /**
   * 保存 Host 一次性精确变更预览（不写入真源）。
   * @param command - Owner 待执行的记忆管理命令。
   * @param signal - 取消调用的中止信号。
   * @returns 登记在 Host 的一次性预览计划。
   */
  @Remote
  async prepareOwner(command: MemoryOwnerCommand, signal: AbortSignal): Promise<MemoryOwnerPlan> {
    this.requireOwner()
    const combined = this.ownerControl(signal)
    await Promise.resolve()
    if (command.kind === 'remember' || command.kind === 'changeScope') {
      const scope = command.scope
      if (scope !== undefined && !this.store.ownerScopeKnown(scope)) {
        const agents = this.ctx.get('agents')
        const known = scope.kind === 'session'
          ? listLiveRootAgents(agents).some(a => a.session.id === scope.sessionId && isLiveNonSubagentRoot(agents, a))
          : scope.kind === 'workspace' && this.ctx.get('workspaceRegistry')?.list().some(w => w.id === scope.workspaceId)
        if (!known) throw new Error('memory: 请选择已存在的真实范围。')
      }
    }
    return this.store.prepareOwner(command, combined, (first, second) => this.ownerOverlap(first, second))
  }

  /**
   * 消费并原子提交 Host 登记的一次性预览计划。
   * @param planId - 由 `prepareOwner` 返回的预览计划 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 计划提交后的记忆写入或变更结果。
   */
  @Remote
  async commitOwner(planId: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    this.requireOwner()
    return this.store.commitOwner(planId, this.ownerControl(signal))
  }

  /**
   * 丢弃预览计划，不写入真源。
   * @param planId - 待取消的预览计划 ID。
   * @param signal - 取消调用的中止信号。
   */
  @Remote
  async cancelOwner(planId: string, signal: AbortSignal): Promise<void> {
    this.ownerControl(signal)
    await Promise.resolve()
    this.store.cancelOwner(planId)
  }

  /**
   * 当前会话记忆簿只读分页查看。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param pendingPage - 待审草稿页码。
   * @param approvedPage - 已确认记忆页码。
   * @param historyPage - 历史归档页码。
   * @param evolutionPage - 演化记录页码。
   * @param signal - 取消调用的中止信号。
   * @returns 当前会话可见的分页记忆簿总览。
   */
  @Remote
  async overview(
    agent: Agent, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.loadOverview(() => this.store.sessionOverview(view, 'all', pendingPage, approvedPage, historyPage, evolutionPage, undefined, combined))
  }

  /**
   * 当前会话记忆簿按范围/分类/关键词搜索并分页查看。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param filter - 范围与状态筛选条件。
   * @param pendingPage - 待审草稿页码。
   * @param approvedPage - 已确认记忆页码。
   * @param historyPage - 历史归档页码。
   * @param evolutionPage - 演化记录页码。
   * @param query - 关键词及分类筛选查询。
   * @param signal - 取消调用的中止信号。
   * @returns 匹配查询条件的当前会话记忆簿总览。
   */
  @Remote
  async sessionSearch(
    agent: Agent, filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number,
    historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.loadOverview(() =>
      this.store.sessionOverview(view, filter, pendingPage, approvedPage, historyPage, evolutionPage, query, combined))
  }

  /**
   * 打开官方草稿审阅问答卡，不触发模型请求。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param ids - 待审阅的草稿记忆 ID 列表。
   * @param signal - 取消调用的中止信号。
   * @returns 用户对草稿的批准与拒绝结果。
   */
  @Remote
  async review(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<MemoryDecision> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return ids.length === 0 ? { approve: [], reject: [] } : this.host.confirm(ids, { agent, signal: combined, view })
  }

  /**
   * 在后台请求一次非持久化记忆整理建议文本。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 后台模型生成的整理建议纯文本。
   */
  @Remote
  async requestReview(agent: Agent, signal: AbortSignal): Promise<{ text: string }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    const listing = this.store.listApproved(view).slice(0, 80)
      .map((record, index) => `${index + 1}. [${record.category}] ${record.text}`).join('\n').slice(0, 6000)
    return { text: await backgroundText(this.ctx, agent, `${MEMORY_REVIEW_INSTRUCTION}\n\n当前可见的长期记忆：\n${listing || '（空）'}`, combined) }
  }

  /**
   * 用户手动保存长期记忆（敏感内容或跨范围提升全局先弹窗确认）。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param text - 待保存的记忆陈述文本。
   * @param category - 记忆分类（用户事实或共同经历）。
   * @param scope - 目标作用域类型；省略时按内容自动推断。
   * @param expiresAt - 可选 ISO 过期时间字符串。
   * @param signal - 取消调用的中止信号。
   * @returns 记忆写入结果，或用户取消确认时的 `{ cancelled: true }`。
   */
  @Remote
  remember(
    agent: Agent, text: string, category: MemoryCategory,
    scope: MemoryScope['kind'] | undefined, expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    const cleanExpiresAt = expiresAt === '' ? undefined : expiresAt
    const inferredKind = defaultScopeKind(text, cleanExpiresAt)
    const selected = scope === undefined ? defaultScope(text, view, cleanExpiresAt) : this.scope(scope, view)
    return this.host.write(
      this.input(agent, text, category, selected, expiresAt),
      view,
      { agent, signal: combined, view },
      needsSensitiveConfirmation(text) || (scope === 'global' && inferredKind !== 'global'),
    )
  }

  private executeCorrection(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal, evolutionIntent?: EvolutionIntentKind,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input: MemoryProposal = {
      ...this.input(agent, text, old.category, old.scope, expiresAt),
      replaces: old.id,
      ...pickDefined({ evolutionIntent }),
    }
    return needsSensitiveConfirmation(text)
      ? this.host.write(input, view, { agent, signal: combined, view }, true)
      : this.store.correct(input, view, combined, { confirmed: true, approval: 'user-edit' })
  }

  /**
   * 用户更正可见条目并保留演化历史（默认沿用状态变迁 `change` 兼容旧调用方）。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待更正的现有记忆 ID。
   * @param text - 更正后的记忆正文。
   * @param expiresAt - 可选 ISO 过期时间字符串。
   * @param signal - 取消调用的中止信号。
   * @returns 记忆更正结果，或用户取消敏感确认时的 `{ cancelled: true }`。
   */
  @Remote
  correct(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    this.requireOwner()
    return this.executeCorrection(agent, id, text, expiresAt, signal)
  }

  /**
   * 用户显式指定演化意图（`change` 状态变迁 vs `correct` 纠错失效并清理错误情景线）更正可见条目。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待更正的现有记忆 ID。
   * @param text - 更正后的记忆正文。
   * @param expiresAt - 可选 ISO 过期时间字符串。
   * @param evolutionIntent - 演化意图：`change` 或 `correct`。
   * @param signal - 取消调用的中止信号。
   * @returns 记忆更正结果，或用户取消敏感确认时的 `{ cancelled: true }`。
   */
  @Remote
  correctWithIntent(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, evolutionIntent: 'change' | 'correct', signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    this.requireOwner()
    const allowedIntents: readonly string[] = ['change', 'correct']
    if (!allowedIntents.includes(evolutionIntent)) {
      throw new Error('memory: evolutionIntent 必须为 "change" 或 "correct"。')
    }
    return this.executeCorrection(agent, id, text, expiresAt, signal, evolutionIntent)
  }

  /**
   * 变更记忆作用域（扩为 global 或跨会话收敛至 session 先确认）。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待调整作用域的记忆 ID。
   * @param kind - 目标作用域类型。
   * @param signal - 取消调用的中止信号。
   * @returns 作用域变更结果，或用户取消确认时的 `{ cancelled: true }`。
   */
  @Remote
  changeScope(
    agent: Agent, id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input = { ...this.input(agent, old.text, old.category, this.scope(kind, view), old.expiresAt), replaces: id }
    const crossSessionDowngrade = kind === 'session' && old.scope.kind === 'global'
      && (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal' || old.source.sessionId !== view.sessionId)
    if ((kind === 'global' && old.scope.kind !== 'global') || crossSessionDowngrade) {
      return this.host.write(input, view, { agent, signal: combined, view }, true)
    }
    return this.store.correct(input, view, combined, { confirmed: true, approval: 'user-scope' })
  }

  /**
   * 忘记当前会话可见的 1–20 条记忆及派生依赖。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param ids - 需忘记的去重记忆 ID 列表（1–20 条）。
   * @param signal - 取消调用的中止信号。
   * @returns 已执行忘记处理的记忆 ID 列表。
   */
  @Remote
  async forget(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<{ forgotten: MemoryId[] }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    if (ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('memory: 需要1–20个不同条目。')
    const records = ids.map((id) => {
      const row = this.store.getForgettable(id, view)
      if (!row) throw new Error('memory: 条目已失效或不可见。')
      return row
    })
    await this.store.forget(ids, combined, records, view)
    return { forgotten: ids }
  }

  /**
   * 撤销指定演化生成恢复版本。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待撤销的演化条目或版本标识。
   * @param signal - 取消调用的中止信号。
   * @returns 撤销后恢复的记忆记录列表。
   */
  @Remote
  undo(agent: Agent, id: string, signal: AbortSignal): Promise<MemoryRecord[]> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.store.undo(id, view, combined)
  }

  /**
   * 一键撤销单次工具或会话记忆写入。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待回退的记忆 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 写入回退结果详情。
   */
  @Remote
  async revertWrite(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<MemoryRevertResult> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.store.revertWrite(id, view, combined)
  }

  /**
   * 切换谨慎模式开关。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param enabled - 目标谨慎模式开关状态。
   * @param signal - 取消调用的中止信号。
   * @returns 持久化后的实际开关状态。
   */
  @Remote
  async setCautious(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }> {
    this.requireOwner()
    const { combined } = this.control(agent, signal)
    await this.store.setCautious(enabled, combined)
    return { enabled: this.store.cautious() }
  }

  /**
   * 当前会话删除单条可见近期要点。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待删除的近期要点 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 是否成功删除。
   */
  @Remote
  async removeRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return { removed: await this.store.removeRecentNote(id, combined, view) }
  }

  /**
   * 当前会话撤回单条近期要点的跨会话共享。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待撤回共享的近期要点 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的要点 ID 与 `session` 共享状态。
   */
  @Remote
  async unshareRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return { id: (await this.store.unshareRecentNote(id, combined, view)).id, sharing: 'session' }
  }

  /**
   * 全局管理页删除单条近期要点。
   * @param id - 待删除的近期要点 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 是否成功删除。
   */
  @Remote
  async removeOwnerRecent(id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    this.requireOwner()
    return { removed: await this.store.removeRecentNote(id, this.ownerControl(signal)) }
  }

  /**
   * 全局管理页撤回单条近期要点的跨会话共享。
   * @param id - 待撤回共享的近期要点 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的要点 ID 与 `session` 共享状态。
   */
  @Remote
  async unshareOwnerRecent(id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    this.requireOwner()
    return { id: (await this.store.unshareRecentNote(id, this.ownerControl(signal))).id, sharing: 'session' }
  }

  /**
   * 读取未巩固海马体线索计数、轻提示标记与最近做梦日期。
   * @param sessionId - 可选目标会话 ID；省略时查询全局待巩固状态。
   * @param signal - 可选取消调用的中止信号。
   * @returns 未巩固线索数量、是否提示整理与最近做梦日期。
   */
  @Remote
  async getCueStatus(sessionId?: string, signal?: AbortSignal): Promise<{ count: number; shouldPrompt: boolean; lastDreamDay?: string }> {
    this.ownerControl(signal)
    await Promise.resolve()
    return this.store.getCueStatus(sessionId)
  }

  /**
   * 在指定主会话（及待巩固桌宠会话）触发海马体记忆巩固提取。
   * @param sessionId - 触发巩固的主会话或桌宠会话 ID。
   * @param trigger - 巩固触发类型（`manual` 或 `compaction`）。
   * @param signal - 可选取消调用的中止信号。
   * @returns 已提交记忆、待审草稿与可选跳过原因。
   */
  @Remote
  async consolidateNow(sessionId: string, trigger?: 'manual' | 'compaction', signal?: AbortSignal): Promise<{
    committed: { id: string; text: string; sourceRefs: string[] }[]
    drafts: { id: string; text: string; reason: string }[]
    skippedReason?: string
  }> {
    this.requireOwner()
    const combined = this.ownerControl(signal)
    const effectiveTrigger = trigger === 'compaction' ? 'compaction' : 'manual'
    const runTrackedConsolidation = (targetId: string, observeFn?: ObserveSessionEvents) => {
      const task = consolidateCues({
        ctx: this.ctx, store: this.store, sessionId: targetId, trigger: effectiveTrigger, signal: combined,
        ...pickDefined({ observe: observeFn, recallStrategy: this.getRecallStrategy?.(), trackBackgroundTask: this.trackBackgroundTask }),
      })
      return this.trackBackgroundTask === undefined ? task : this.trackBackgroundTask(task)
    }
    const primary = await runTrackedConsolidation(sessionId, this.observe)
    const callerSession = sessionId.trim()
    if (isPetEphemeralSession(callerSession) || isSignalAborted(combined)) return primary
    const petSessionIds = this.store.listPendingPetSessionIds().filter((id) => {
      const origin = voiceOriginSessionId(id); return origin === undefined || origin === callerSession
    })
    if (petSessionIds.length === 0) return primary
    const committed = [...primary.committed], drafts = [...primary.drafts]
    let petConsolidatedAny = false
    for (const petSessionId of petSessionIds) {
      if (isSignalAborted(combined)) break
      const petResult = await runTrackedConsolidation(petSessionId)
      if (petResult.committed.length > 0 || petResult.drafts.length > 0) {
        petConsolidatedAny = true; committed.push(...petResult.committed); drafts.push(...petResult.drafts)
      }
    }
    return petConsolidatedAny ? { committed, drafts } : primary
  }

  /**
   * 忽略未巩固线索整理轻提示直到产生新线索。
   * @param sessionId - 可选目标会话 ID。
   * @param signal - 可选取消调用的中止信号。
   */
  @Remote async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    this.requireOwner()
    await this.store.dismissCuePrompt(sessionId, this.ownerControl(signal))
  }

  /**
   * 读取供桌宠与界面消费的近 7 日全局脱敏非敏感摘要。
   * @param _sessionId - 保留兼容参数的会话 ID（当前忽略）。
   * @param signal - 可选取消调用的中止信号。
   * @returns 全局脱敏非敏感摘要项列表。
   */
  @Remote
  async getPetDigest(_sessionId?: string, signal?: AbortSignal): Promise<readonly MemoryPetDigestItem[]> {
    this.ownerControl(signal)
    await Promise.resolve()
    return this.store.getPetDigest()
  }

  private parseSubagentPreviewText(payloadJson: string): string {
    try {
      const parsed: unknown = JSON.parse(payloadJson)
      if (isPlainRecord(parsed) && typeof parsed['text'] === 'string') {
        return parsed['text'].replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        this.ctx.logger.debug('memory: unexpected subagent proposal payloadJson parse failure: %s', error)
      }
    }
    return ''
  }

  /**
   * 会话侧一等原子挪窝/重新归类/升格全局。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 待迁移或更新的记忆 ID。
   * @param update - 领域、类别、主题、掌握度、作用域或正文增量字段。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的记忆记录。
   */
  @Remote moveOrPromote(
    agent: Agent, id: MemoryId,
    update: {
      readonly domain?: MemoryDomain
      readonly kind?: MemoryKind
      readonly topic?: string
      readonly mastery?: MemoryMastery
      readonly scopeKind?: MemoryScope['kind']
      readonly text?: string
    },
    signal: AbortSignal,
  ): Promise<MemoryRecord> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal), { scopeKind, ...rest } = update
    const nextScope = scopeKind === undefined ? undefined : this.scope(scopeKind, view)
    const overlap = this.ctx.get('workspaceRegistry') === undefined ? undefined : (f: MemoryScope, s: MemoryScope) => this.ownerOverlap(f, s)
    return this.store.moveOrPromote(id, { ...pickDefined(rest), ...pickDefined({ scope: nextScope }) }, view, combined, overlap)
  }

  /**
   * Owner 全局视图原子挪窝/重新归类/升格全局。
   * @param id - 待迁移或更新的记忆 ID。
   * @param update - 领域、类别、主题、掌握度、作用域或正文增量字段。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的记忆记录。
   */
  @Remote moveOrPromoteOwner(
    id: MemoryId,
    update: {
      readonly domain?: MemoryDomain
      readonly kind?: MemoryKind
      readonly topic?: string
      readonly mastery?: MemoryMastery
      readonly scope?: MemoryScope
      readonly text?: string
    },
    signal: AbortSignal,
  ): Promise<MemoryRecord> {
    this.requireOwner()
    return this.store.moveOrPromote(id, update, undefined, this.ownerControl(signal), (first, second) => this.ownerOverlap(first, second))
  }

  /**
   * 会话侧推进学习域 FSRS-6 复测打分。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 学习记忆 ID。
   * @param rating - FSRS-6 复习评分（1–4）。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的记忆记录及是否晋升为已掌握。
   */
  @Remote recordStudyReview(
    agent: Agent, id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal); return this.store.recordStudyReview(id, rating, view, combined)
  }

  /**
   * Owner 全局视图推进学习域 FSRS-6 复测打分。
   * @param id - 学习记忆 ID。
   * @param rating - FSRS-6 复习评分（1–4）。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的记忆记录及是否晋升为已掌握。
   */
  @Remote recordOwnerStudyReview(id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly promotedToMastered: boolean }
  > {
    this.requireOwner()
    return this.store.recordStudyReview(id, rating, undefined, this.ownerControl(signal))
  }

  /**
   * 列出当前视图到期的 FSRS-6 学习复测队列。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param limit - 返回条数上限；省略时默认 10。
   * @param signal - 取消调用的中止信号。
   * @returns 按紧迫度排序的待复习记录列表。
   */
  @Remote async listDueStudyReviews(agent: Agent, limit: number | undefined, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly urgency: number }[]
  > {
    this.requireOwner()
    await Promise.resolve()
    return this.store.listDueStudyReviews(this.control(agent, signal).view, limit ?? 10)
  }

  /**
   * Owner 全局视角列出到期的学习复习条目。
   * @param limit - 返回条数上限；省略时默认 10。
   * @param signal - 取消调用的中止信号。
   * @returns 按紧迫度排序的待复习记录列表。
   */
  @Remote async listOwnerDueStudyReviews(limit: number | undefined, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly urgency: number }[]
  > {
    this.ownerControl(signal)
    await Promise.resolve()
    return this.store.listDueStudyReviews(undefined, limit ?? 10)
  }

  /**
   * 按事务/版本 ID 执行前向版本级因果闭包回滚。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param targetTxIdOrRecordId - 目标事务 ID 或记忆记录 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 已恢复记录、受污染 ID 与待重验 ID 集合。
   */
  @Remote rollbackCausalClosure(agent: Agent, targetTxIdOrRecordId: string, signal: AbortSignal): Promise<
    { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] }
  > {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.store.rollbackCausalClosure(targetTxIdOrRecordId, view, combined)
  }

  /**
   * Owner 全局视图执行因果闭包回滚。
   * @param targetTxIdOrRecordId - 目标事务 ID 或记忆记录 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 已恢复记录、受污染 ID 与待重验 ID 集合。
   */
  @Remote rollbackOwnerCausalClosure(targetTxIdOrRecordId: string, signal: AbortSignal): Promise<
    { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] }
  > {
    this.requireOwner()
    return this.store.rollbackCausalClosure(targetTxIdOrRecordId, undefined, this.ownerControl(signal))
  }

  /**
   * 扫描本地 `files/cards/*.md` 的外部编辑器修改。
   * @param signal - 取消调用的中止信号。
   * @returns 本地卡片外部修改扫描报告。
   */
  @Remote scanLocalCardEdits(signal: AbortSignal): Promise<MemoryCardScanReport> {
    this.ownerControl(signal); return this.store.scanLocalCardEdits()
  }

  /**
   * 提交用户确认后的本地 Markdown 卡片修改。
   * @param diffs - 用户审阅确认的卡片差异列表。
   * @param signal - 取消调用的中止信号。
   * @returns 更新、删除与跳过条目计数。
   */
  @Remote async commitLocalCardEdits(
    diffs: MemoryCardEditDiff[], signal: AbortSignal,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    this.requireOwner()
    const combined = this.ownerControl(signal), scanned = await this.store.scanLocalCardEdits()
    const verified = verifyLocalCardEditDiffs(diffs, scanned.diffs)
    const result = await this.store.commitLocalCardEdits(verified, combined, (first, second) => this.ownerOverlap(first, second))
    return { ...result, skipped: result.skipped + (diffs.length - verified.length) }
  }

  /**
   * 读取当前根会话待确认的子代理建议数量与脱敏预览。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 待处理子代理提案总数与最多 6 条脱敏预览。
   */
  @Remote async listPendingSubagentProposals(
    agent: Agent, signal: AbortSignal,
  ): Promise<{ readonly count: number; readonly previews: readonly { readonly id: string; readonly text: string }[] }> {
    this.requireOwner()
    this.control(agent, signal)
    await Promise.resolve()
    const pending = this.store.listPendingSubagentProposals(agent.session.id)
    const previews = pending.slice(0, 6).map(row => ({ id: row.proposalId, text: this.parseSubagentPreviewText(row.payloadJson) }))
    return { count: pending.length, previews }
  }

  /**
   * 忽略当前根会话待处理的子代理建议。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 被忽略的子代理建议数量。
   */
  @Remote async dismissSubagentProposals(agent: Agent, signal: AbortSignal): Promise<{ readonly dismissed: number }> {
    this.requireOwner()
    this.control(agent, signal)
    await Promise.resolve()
    return { dismissed: this.store.dismissSubagentProposals(agent.session.id) }
  }

  /**
   * 手动结算当前根会话待处理的子代理提案箱 Outbox。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 结算提交的记忆、草稿及放弃条目数。
   */
  @Remote settleSubagentProposals(
    agent: Agent, signal: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal); return this.store.settleSubagentProposals(agent.session.id, view, combined)
  }

  /**
   * 桥接交互实验台 `avenlo/explain-reaction`（顿悟/困惑）进入学习记忆与 FSRS-6。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param payload - 反应类型与概念主题/标题/细节载荷。
   * @param signal - 取消调用的中止信号。
   * @returns 已更新记忆 ID（若命中或落盘）及是否进入待审草稿。
   */
  @Remote async recordExplainReaction(
    agent: Agent,
    payload: { readonly kind: 'aha' | 'confused'; readonly topic?: string; readonly title?: string; readonly detail?: string },
    signal: AbortSignal,
  ): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    const label = (payload.title ?? payload.topic ?? '').trim()
    if (label.length === 0) return { queuedCue: false }
    const q = label.toLocaleLowerCase()
    const existing = this.store.listApproved(view).find(row => row.domain === 'study'
      && (row.topic?.toLocaleLowerCase() === q || (q.length >= 3 && row.text.toLocaleLowerCase().includes(q))))
    if (existing !== undefined) {
      await this.store.recordStudyReview(existing.id, payload.kind === 'aha' ? 3 : 1, view, combined)
      return { updatedRecordId: existing.id, queuedCue: false }
    }
    const suffix = payload.detail ? `（${payload.detail.slice(0, 60)}）` : ''
    const text = payload.kind === 'aha' ? `已初步理解 ${label}${suffix}，待后续间隔复测巩固` : `对 ${label} 存在薄弱理解或卡点${suffix}`
    refuseSecrets(label); refuseDeniedWrite(label)
    if (payload.detail !== undefined) { refuseSecrets(payload.detail); refuseDeniedWrite(payload.detail) }
    const written = await this.store.remember({
      category: 'user_fact', text, scope: { kind: 'global' }, domain: 'study',
      kind: payload.kind === 'confused' ? 'weak_concept' : 'template',
      topic: label.slice(0, 48), mastery: payload.kind === 'confused' ? 'weak' : 'reviewing', trustTier: 'T1_CONFIRMED',
      source: { sessionId: agent.session.id, seqs: [], detail: payload.kind === 'aha' ? '交互实验台顿悟反馈' : '交互实验台困惑反馈', nature: 'reported' },
    }, view, combined, { approval: 'explain-reaction' })
    return { ...pickDefined({ updatedRecordId: written.record?.id }), queuedCue: written.state === 'draft' }
  }

  /**
   * 手动触发后台向量索引预热。
   * @param signal - 取消调用的中止信号。
   * @returns 预热条数与是否跳过。
   */
  @Remote warmVectors(signal: AbortSignal): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    this.requireOwner()
    return this.store.warmVectorsAsync(this.ownerControl(signal), 32)
  }

  /**
   * 会话侧只读记忆健康与抗腐化审计。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 当前会话可见记忆健康报告。
   */
  @Remote async inspectHealth(agent: Agent, signal: AbortSignal): Promise<MemoryHealthReport> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.runHealth(combined, view)
  }

  /**
   * Owner 全局视角只读记忆健康与抗腐化审计。
   * @param signal - 取消调用的中止信号。
   * @returns 全局记忆健康报告。
   */
  @Remote async inspectOwnerHealth(signal: AbortSignal): Promise<MemoryHealthReport> {
    this.requireOwner()
    return this.runHealth(this.ownerControl(signal))
  }

  /**
   * 会话侧执行 Auto-Dream 2.0 安全维护，幂等暂存可审阅合并草稿。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 维护健康摘要与暂存草稿列表。
   */
  @Remote async runDreamHygiene(agent: Agent, signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    this.requireOwner()
    const { combined, view } = this.control(agent, signal)
    return this.runDream(combined, view)
  }

  /**
   * Owner 全局视角执行 Auto-Dream 2.0 安全维护。
   * @param signal - 取消调用的中止信号。
   * @returns 维护健康摘要与暂存草稿列表。
   */
  @Remote async runOwnerDreamHygiene(signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    this.requireOwner()
    return this.runDream(this.ownerControl(signal))
  }

  /**
   * 读取当前根会话临时记忆策略。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param signal - 取消调用的中止信号。
   * @returns 当前会话临时记忆策略。
   */
  @Remote async getSessionPolicy(agent: Agent, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    this.requireOwner()
    await Promise.resolve()
    return this.store.getSessionPolicy(this.control(agent, signal).view.sessionId)
  }

  /**
   * 切换当前根会话临时记忆滤镜模式。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param lens - 目标临时记忆滤镜模式。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote async setSessionLens(agent: Agent, lens: SessionMemoryLens, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    this.requireOwner()
    await Promise.resolve()
    return this.store.setSessionLens(this.control(agent, signal).view.sessionId, lens)
  }

  /**
   * 在当前会话临时忽略指定记忆条目。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 需临时屏蔽的记忆 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote async muteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    this.requireOwner()
    await Promise.resolve()
    return this.store.muteRecordForSession(this.control(agent, signal).view.sessionId, id)
  }

  /**
   * 恢复当前会话中被临时忽略的记忆条目。
   * @param agent - 当前操作所属的主会话 Agent。
   * @param id - 需解除屏蔽的记忆 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote async unmuteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    this.requireOwner()
    await Promise.resolve()
    return this.store.unmuteRecordForSession(this.control(agent, signal).view.sessionId, id)
  }

  /**
   * 列出当前工作区或全局的前瞻性触发提醒。
   * @param workspaceId - 可选工作区 ID；省略时返回全局可见触发器。
   * @param signal - 取消调用的中止信号。
   * @returns 前瞻性触发器列表。
   */
  @Remote async listProspectiveTriggers(
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger[]> {
    this.ownerControl(signal)
    await Promise.resolve()
    return this.store.v3.listProspectiveTriggers(workspaceId)
  }

  /**
   * 新增一条前瞻性触发提醒。
   * @param input - 触发器创建载荷。
   * @param workspaceId - 可选默认工作区 ID（载荷未显式指定时回填）。
   * @param signal - 取消调用的中止信号。
   * @returns 已创建的前瞻性触发器记录。
   */
  @Remote async addProspectiveTrigger(
    input: CreateProspectiveTriggerInput,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger> {
    this.ownerControl(signal)
    const ws = input.workspaceId === undefined && workspaceId ? { workspaceId } : {}
    return this.store.v3.addProspectiveTrigger({ ...input, ...ws })
  }

  /**
   * 将指定前瞻性触发提醒标记为已完成。
   * @param id - 目标触发器 ID。
   * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的触发器记录；不存在时返回 `undefined`。
   */
  @Remote async resolveProspectiveTrigger(
    id: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger | undefined> {
    this.ownerControl(signal)
    return this.store.v3.resolveProspectiveTrigger(id)
  }

  /**
   * 推迟指定前瞻性触发提醒至给定时间。
   * @param id - 目标触发器 ID。
   * @param snoozeUntil - 推迟目标 ISO 时间字符串。
   * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
   * @param signal - 取消调用的中止信号。
   * @returns 更新后的触发器记录；不存在时返回 `undefined`。
   */
  @Remote async snoozeProspectiveTrigger(
    id: string,
    snoozeUntil: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger | undefined> {
    this.ownerControl(signal)
    return this.store.v3.snoozeProspectiveTrigger(id, snoozeUntil)
  }

  /**
   * 删除指定前瞻性触发提醒。
   * @param id - 目标触发器 ID。
   * @param _workspaceId - 保留兼容参数的工作区 ID（当前忽略）。
   * @param signal - 取消调用的中止信号。
   * @returns 删除成功时返回 `true`。
   */
  @Remote async removeProspectiveTrigger(
    id: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.ownerControl(signal)
    return this.store.v3.removeProspectiveTrigger(id)
  }

  /**
   * 忽略指定的信念波及提醒并持久化忽略状态。
   * @param alertId - 波及提醒 ID。
   * @param targetRecordId - 可选关联目标记忆 ID。
   * @param signal - 取消调用的中止信号。
   * @returns 是否成功记录忽略状态。
   */
  @Remote async dismissRippleAlert(
    alertId: string,
    targetRecordId: MemoryId | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.ownerControl(signal)
    const ok = this.store.v3.dismissRippleAlert(alertId, targetRecordId)
    await this.store.v3.flushDismissals()
    return ok
  }

  /**
   * 对一对冲突记忆执行 Owner 仲裁处理。
   * @param olderId - 较早记忆 ID。
   * @param newerId - 较新记忆 ID。
   * @param action - 仲裁动作。
   * @param signal - 取消调用的中止信号。
   * @returns 冲突仲裁执行结果。
   */
  @Remote async resolveConflictPair(
    olderId: MemoryId,
    newerId: MemoryId,
    action: ConflictArbitrationAction,
    signal: AbortSignal,
  ): Promise<ResolveConflictResult> {
    this.requireOwner()
    return this.store.resolveConflictPair(olderId, newerId, action, this.ownerControl(signal))
  }
}
