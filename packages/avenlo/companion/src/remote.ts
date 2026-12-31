/** 用户搭子视图与成长开关，复用原 Host 存储。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { CompanionStore } from './store.ts'
import type {
  BodyActionOutcome, CompanionAmbientNow, CompanionGenerationKind, CompanionLearningAnchorInput,
  CompanionLifeHeroSnapshot, CompanionLifestyleView, CompanionSnapshot, CompanionUserRhythmSummary,
  GrowthEvolutionResult, GrowthEvolutionScope, GrowthId, GrowthUpdate, LifeHistoryTarget,
  PersonaBaseline, PersonaRecord, PersonaTreeView, PersonaUpdate, StudyPedagogyMode,
} from './types.ts'
import { checkGrowthRetention } from './growth-retention.ts'
import { normalizeAutoScheduleSettings } from './life.ts'
import type { DayPlan, LifeCommand, LifeOverview } from './life.ts'
import type { CompanionLifeScheduler } from './life-scheduler.ts'
import type { BodyAction, BodyOverview, BodyUpdate } from './body-state.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import type { CrossSurfaceGrowthCoordinator } from './cross-surface-growth.ts'
import type { AttentionEscalation } from './attention-arbiter.ts'
import {
  acknowledgeEscalationOp,
  clearUserRhythmOp,
  getUserRhythmSummaryOp,
  listEscalationsOp,
  recordLearningSignalOp,
} from './remote-ops.ts'
import {
  streamAmbientChanges,
  streamExpressionChanges,
  streamLifestyleChanges,
  streamSettingsRevisions,
  validateAutoScheduleArgs,
  waitForObserverChange,
} from './remote-extra-ops.ts'
import {
  addPersonalTodoOp,
  listPersonalTodosOp,
  removePersonalTodoOp,
  togglePersonalTodoOp,
  updatePersonalTodoOp,
  type PersonalTodoCreateInput,
  type PersonalTodoPatch,
  type PersonalTodoRecord,
} from './personal-todo-service.ts'
import type { UserRhythmStore } from './user-rhythm-store.ts'
import { emitCompanionUpdated } from './events.ts'
import { findIdleRootAgent, isAbortSignalLike, isLiveRootAgent, listLiveRootAgents, pickDefined, resolveDualSessionSignalArgs } from './shared.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { avenloCompanionUi: CompanionUiRemote }
}

/** 用户读取搭子并管理成长总开关；不读取别的插件状态。 */
export class CompanionUiRemote extends TypertRemoteService {
  private revision = 0
  private readonly observers = new Set<() => void>()

  /** 同一Store提交后唤醒用户资源流；没有资料载荷或跨插件状态读取。 */
  changed(): void { this.revision++; for (const notify of this.observers) notify() }

  private waitForChange(version: number, signal: AbortSignal): Promise<void> {
    return waitForObserverChange(this.observers, () => this.revision, version, signal)
  }
  /**
   * @param ctx - 原 Host fiber。
   * @param store - 已打开的唯一人设拥有者。
   * @param lifetime - 所属插件生命周期。
   * @param publish - 成功提交后发布本包自有状态的回调。
   * @param generation - 当前 Host 为工具与界面共同持有的生成授权桥。
   * @param scheduler - 可选生活自主调度器，设置提交后同步托管任务。
   */
  constructor(
    ctx: Context,
    private readonly store: CompanionStore,
    private readonly lifetime: AbortSignal,
    private readonly publish: () => void = () => {},
    private readonly generation?: CompanionGenerationBridge,
    private readonly scheduler?: CompanionLifeScheduler,
    private readonly readSharedMemoryCount?: (now?: number) => number,
    private readonly rhythmStore?: UserRhythmStore,
    private readonly crossSurfaceGrowth?: CrossSurfaceGrowthCoordinator,
  ) {
    super(ctx, 'avenloCompanionUi', { namespace: 'avenloCompanion' })
    const offEscalation = ctx.on('avenlo/attention-escalation-changed', () => {
      if (!this.lifetime.aborted) {
        this.changed()
      }
    }, { global: true })
    lifetime.addEventListener('abort', offEscalation, { once: true })
  }

  /**
   * 用户读取当前人设，不唤醒模型或改变配置。
   * @param signal - 当前界面请求取消信号。
   * @returns 仅人设副本；全局心情和会话姿态由current返回。
   */
  @Remote
  persona(signal: AbortSignal): PersonaRecord {
    this.globalControl(signal)
    return this.store.persona()
  }

  /** 未选择会话时读取全局人设、心情和模拟生理，不创建会话或改变事件时间。
   * @param signal - 当前界面请求取消信号；插件卸载后同样拒绝读取。
   * @returns 同一Store的人设副本与全局快照，不包含会话姿态。
   */
  @Remote
  globalCurrent(signal: AbortSignal): { persona: PersonaRecord; current: CompanionSnapshot } {
    this.globalControl(signal)
    return { persona: this.store.persona(), current: this.store.snapshot() }
  }

  private streamBase(signal: AbortSignal) {
    return {
      signal: this.globalControl(signal),
      readRevision: () => this.revision,
      waitForChange: (version: number, waitSignal: AbortSignal) => this.waitForChange(version, waitSignal),
    }
  }

  private finishTodoMutation<T>(result: T): T {
    this.changed()
    emitCompanionUpdated(this.ctx, 'life')
    return result
  }

  /**
   * 订阅桌宠表达需要的全局静默判定和模拟心情标签。
   * @param signal - 拥有者界面取消信号。
   * @returns 仅表达状态，随同一搭子存储提交更新，插件卸载时结束。
   */
  @Remote({ mode: 'stream' })
  watchExpression(signal: AbortSignal): AsyncIterable<{ silent: boolean; moodLabel: string }> {
    this.assertOwner()
    return streamExpressionChanges({ ...this.streamBase(signal), readCurrent: () => this.store.expressionStatus() })
  }

  /**
   * 拥有者读取此刻零 Token 快层模拟日常状态、当前活动时段与临期约定。
   * @param signal - 当前界面请求取消信号。
   * @returns 标明 `simulated: true` 的此刻日常只读视图。
   */
  @Remote
  ambientOverview(signal: AbortSignal): CompanionAmbientNow {
    this.globalControl(signal)
    return this.store.ambientNow()
  }

  /**
   * 拥有者读取搭子主页首屏生命仪表盘整合快照（含生理、此刻日常、10m 桌宠余韵、关系成长与自主调度状态）。
   * @param sessionId - 可选根会话标识（兼容直接传入 AbortSignal 的本地调用签名）。
   * @param signal - 当前界面请求取消信号。
   * @returns 首屏整合只读快照。
   */
  @Remote
  getLifeHeroSnapshot(sessionId?: string, signal?: AbortSignal): Promise<CompanionLifeHeroSnapshot> {
    this.assertOwner()
    const resolved = resolveDualSessionSignalArgs(sessionId, signal, this.ctx.invocation?.signal)
    this.globalControl(resolved.signal)
    const now = Date.now()
    const sharedMemoryCount = this.readSharedMemoryCount?.(now)
    return Promise.resolve(this.store.lifeHeroSnapshot(resolved.sessionId, now, sharedMemoryCount, this.scheduler?.status(now)))
  }

  /**
   * 订阅搭子快层模拟日常状态（此刻活动、作息安静相位与临期约定），在提交或时段跨界变化时推送。
   * @param signal - 拥有者界面或桌宠流取消信号。
   * @returns 只读模拟此刻日常视图流。
   */
  @Remote({ mode: 'stream' })
  watchAmbient(signal: AbortSignal): AsyncIterable<CompanionAmbientNow> {
    this.assertOwner()
    return streamAmbientChanges({
      ...this.streamBase(signal),
      readCurrent: () => this.store.ambientNow(),
      onStepError: (error) => {
        this.ctx.logger.debug('[avenlo-companion] watch stream step error: %s', error instanceof Error ? error.name : String(error))
      },
    })
  }

  /** Follow committed changes to visible companion settings and status.
   * @param signal - Ends the active owner view subscription.
   * @returns Initial and subsequent revision numbers.
   */
  @Remote({ mode: 'stream' })
  watchSettingsChanges(signal: AbortSignal): AsyncIterable<number> {
    this.assertOwner()
    return streamSettingsRevisions(this.streamBase(signal))
  }

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('companion: 仅拥有者的用户界面调用可修改全局设定。')
    }
  }

  private globalControl(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('companion: 仅拥有者的用户界面调用可修改全局设定。')
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private resolveOwnerSignal(signal?: AbortSignal): AbortSignal {
    this.assertOwner()
    return this.globalControl(isAbortSignalLike(signal) ? signal : (this.ctx.invocation?.signal ?? new AbortController().signal))
  }

  /** 用户读取角色日记/复盘/承诺/日程；不唤醒模型或新增资料。
   * @param day - 目标本地日历日，格式 YYYY-MM-DD。
   * @param signal - 请求取消信号，与插件卸载共同终止读取。
   * @returns 同一Store的生活概览副本。
   */
  @Remote
  lifeOverview(day: string, signal: AbortSignal): LifeOverview { this.globalControl(signal); return this.store.lifeOverview(day) }

  /** 拥有者读取指定日完整编辑基线，读取不落盘。
   * @param date - 0001-01-01至9999-12-31的目标日期。
   * @param signal - 请求取消信号，与插件卸载共同终止读取。
   * @returns 当日完整计划副本；不存在时返回null。
   */
  @Remote
  async readDayPlan(date: string, signal: AbortSignal): Promise<DayPlan | null> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    return this.store.readDayPlan(date, combined)
  }

  /** 用户读取原件身体面板，规范饥渴困由同一Store提供。
   * @param month - 日历月份，格式 YYYY-MM。
   * @param day - 面板日历日，格式 YYYY-MM-DD。
   * @param signal - 请求取消信号，与插件卸载共同终止读取。
   * @returns 只读模拟身体面板投影，不代表真实健康记录。
   */
  @Remote
  bodyOverview(month: string, day: string, signal: AbortSignal): BodyOverview {
    this.globalControl(signal)
    return this.store.bodyOverview(month, day)
  }

  /**
   * 用户生活页的官方Remote流；只在真实提交后刷新，不轮询或唤醒模型。
   * @param day - 正在查看的日历日。
   * @param month - 身体面板月份。
   * @param signal - 流取消及所属插件卸载信号。
   * @returns 生活页资源流；每项含当日生活概览与指定月身体面板，直到取消或卸载。
   */
  @Remote({ mode: 'stream' })
  watchLifestyle(day: string, month: string, signal: AbortSignal): AsyncIterable<CompanionLifestyleView> {
    this.assertOwner()
    return streamLifestyleChanges({
      ...this.streamBase(signal),
      readCurrent: () => ({ life: this.store.lifeOverview(day), body: this.store.bodyOverview(month, day) }),
    })
  }

  private assertLiveRootSession(sessionId: string): void {
    const root = listLiveRootAgents(this.ctx).find(
      candidate => candidate.session.id === sessionId
        && candidate.session.id === candidate.id
        && candidate.session.header.origin !== 'subagent',
    )
    if (root === undefined) {
      throw new Error('companion: 请选择当前存活的主会话。')
    }
  }

  /** 用户直接编辑模拟产物或开关；身份和来源不接受客户端自报。
   * @param command - 用户本次提交的显式生活写入操作。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   */
  @Remote
  async applyLife(command: LifeCommand, signal: AbortSignal): Promise<void> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    if (command.kind === 'settings' && command.settings.autoScheduleEnabled === true) {
      const current = this.store.lifeSettings()
      const targetId = command.settings.autoScheduleSessionId === undefined
        ? current.autoScheduleSessionId
        : command.settings.autoScheduleSessionId
      if (typeof targetId === 'string' && targetId.trim().length > 0) {
        this.assertLiveRootSession(targetId.trim())
      }
    }
    await this.store.applyLife(command, { human: true }, combined)
    if (command.kind === 'settings') {
      await this.scheduler?.sync(combined)
    }
    this.publish()
    emitCompanionUpdated(this.ctx, 'life')
  }

  /**
   * 拥有者显式配置模拟生活的自主调度开关与可选目标存活主会话；`sessionId` 传 `null` 时由调度器自动选取活跃空闲主会话。
   * @param enabled - 用户显式选择的自主调度开关值。
   * @param sessionId - 目标存活主会话标识；传 `null` 时启用自动空闲根会话选取或关闭解绑。
   * @param signal - 排队及同步前的取消信号。
   * @returns 已持久化的自主调度开关与目标主会话标识。
   */
  @Remote
  async configureAutoSchedule(
    enabled: boolean,
    sessionId: string | null,
    signal: AbortSignal,
  ): Promise<{ autoScheduleEnabled: boolean; autoScheduleSessionId: string | null }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const { enabled: rawEnabled, sessionId: normalizedId } = validateAutoScheduleArgs(enabled, sessionId)
    if (rawEnabled && normalizedId !== null) this.assertLiveRootSession(normalizedId)
    await this.store.applyLife(
      { kind: 'settings', settings: { autoScheduleEnabled: rawEnabled, autoScheduleSessionId: normalizedId } },
      { human: true },
      combined,
    )
    if (enabled) this.scheduler?.clearBootGrace()
    await this.scheduler?.sync(combined)
    this.publish()
    return normalizeAutoScheduleSettings(this.store.lifeSettings())
  }

  /** Remove the exact journal version selected by the authenticated owner.
   * @param target - Version shown in the confirmation dialog.
   * @param signal - Request cancellation before the write starts.
   */
  @Remote
  async removeLifeHistory(target: LifeHistoryTarget, signal: AbortSignal): Promise<void> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.removeLifeHistory(target, combined)
    this.publish()
  }

  /** 用户编辑模拟身体设定，保留现有人格与规范生理真源。
   * @param update - 用户本次提交的身体设定字段，未提供字段保留。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   */
  @Remote
  async updateBody(update: BodyUpdate, signal: AbortSignal): Promise<void> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.updateBody(update, combined)
    this.publish()
  }

  /** 用户显式调整模拟状态；不推断用户情绪或健康。
   * @param action - 用户显式选择的模拟动作：安抚、惹怒、平复、重抽或喂食/喝水/小憩。
   * @param day - 动作归属的本地日历日，格式 YYYY-MM-DD。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 动作前后的模拟心情变化、衍生指标差值、亲密增量与拟人反馈短句。
   */
  @Remote
  async actBody(action: BodyAction, day: string, signal: AbortSignal): Promise<BodyActionOutcome> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const outcome = await this.store.actBody(action, day, combined)
    this.publish()
    if (action === 'feed' || action === 'drink' || action === 'rest') {
      emitCompanionUpdated(this.ctx, 'vitals')
    } else if (action !== 'reroll') {
      emitCompanionUpdated(this.ctx, 'mood')
    }
    return outcome
  }

  /** 保存用户在界面预览并确认的基础人设，不经过模型工具或创建会话。
   * @param update - 用户本次确认的字段，未提供字段保留。
   * @param expected - 确认界面展示的旧基础值，持锁后不一致则拒绝。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 同一Store中已成功保存的人设副本。
   */
  @Remote
  async savePersona(update: PersonaUpdate, expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>, signal: AbortSignal): Promise<{ persona: PersonaRecord }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const prevPreset = this.store.currentVibePreset()
    const prevProactivity = this.store.proactivity()
    await this.store.updatePersona(update, combined, expected)
    this.publish()
    emitCompanionUpdated(this.ctx, 'persona')
    if (prevPreset !== this.store.currentVibePreset() || prevProactivity !== this.store.proactivity()) {
      emitCompanionUpdated(this.ctx, 'vibe')
    }
    return { persona: this.store.persona() }
  }

  /** 拥有者把当前基础人设保存为独立基准；不改变成长、心情或生理。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   */
  @Remote
  async savePersonaBaseline(signal: AbortSignal): Promise<void> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.savePersonaBaseline(combined)
  }

  /** 拥有者读取已保存的人格基准；缺失返回 null，损坏文件报错。
   * @param signal - 当前界面请求取消信号。
   * @returns 基准快照或尚未保存时的 null。
   */
  @Remote
  async personaBaseline(signal: AbortSignal): Promise<PersonaBaseline | null> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    return this.store.personaBaseline(combined)
  }

  /** 拥有者恢复人格基准；只回写姓名、描述和风格，保留成长及其他模拟状态。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 恢复后的人设副本。
   */
  @Remote
  async restorePersonaBaseline(signal: AbortSignal): Promise<{ persona: PersonaRecord }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.restorePersonaBaseline(combined)
    this.publish()
    emitCompanionUpdated(this.ctx, 'persona')
    return { persona: this.store.persona() }
  }

  /** 拥有者清空全部模拟成长条目；保留基础人设、成长开关、心情、生理与生活状态。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 实际删除的条目数量。
   */
  @Remote
  async clearGrowth(signal: AbortSignal): Promise<{ removed: number }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const removed = await this.store.clearGrowth(combined)
    this.publish()
    if (removed > 0) emitCompanionUpdated(this.ctx, 'growth')
    return { removed }
  }

  /** 用户一键控制全局静默免打扰开关，即时生效并发布到共享状态平面、表达服务与 `'avenlo/silent-changed'` 事件。
   * @param silent - 用户明确选择的免打扰开关值。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 已成功保存的全局静默状态。
   */
  @Remote
  async setSilent(silent: boolean, signal: AbortSignal): Promise<{ silent: boolean }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const prevPreset = this.store.currentVibePreset()
    const prevProactivity = this.store.proactivity()
    await this.store.setSilent(silent, combined)
    this.publish()
    const committed = this.store.silent()
    this.ctx.emit('avenlo/silent-changed', committed)
    if (!committed) this.ctx.emit('avenlo/panic-silent', false)
    if (!committed && (prevPreset === 'focus-silent' || (prevProactivity === 0 && this.store.proactivity() !== 0))) {
      emitCompanionUpdated(this.ctx, 'vibe')
    }
    return { silent: committed }
  }

  /**
   * 拥有者触发全局防社死总闸：原子落盘静默状态、刷新搭子投影并同步广播 `'avenlo/panic-silent'` 与 `'avenlo/silent-changed'`。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 已成功落盘并生效的全局静默状态。
   */
  @Remote
  async panicSilence(signal: AbortSignal): Promise<{ silent: boolean }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.setSilent(true, combined)
    this.publish()
    const committed = this.store.silent()
    this.ctx.emit('avenlo/panic-silent', committed)
    this.ctx.emit('avenlo/silent-changed', committed)
    return { silent: committed }
  }

  private async commitGrowthEnabled(enabled: boolean, combined: AbortSignal): Promise<{ enabled: boolean }> {
    const before = this.store.persona().growthEnabled
    await this.store.setGrowthEnabled(enabled, combined)
    this.publish()
    const after = this.store.persona().growthEnabled
    if (after !== before) emitCompanionUpdated(this.ctx, 'growth')
    return { enabled: after }
  }

  /** 用户直接控制全局模拟成长开关，无需选择会话。
   * @param enabled - 用户明确选择的开关值。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 已成功保存的开关值。
   */
  @Remote
  async setGlobalGrowthEnabled(enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }> {
    this.assertOwner()
    return this.commitGrowthEnabled(enabled, this.globalControl(signal))
  }

  /** 用户直接增加模拟特征，复用模型工具的凭据与用户事实保留限制。
   * @param text - 本次输入的模拟特征正文；来源由Host固定标注。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 新条目身份、是否保留及因预算被逐出的身份。
   */
  @Remote
  async addGrowth(text: string, signal: AbortSignal): Promise<{ id: GrowthId; retained: boolean; evicted: GrowthId[] }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    checkGrowthRetention([text], text)
    const result = await this.store.addGrowth({ text, source: '用户界面直接编辑的模拟特征；非真实经历' }, combined)
    this.publish()
    if (result.retained) emitCompanionUpdated(this.ctx, 'growth')
    return { id: result.id, retained: result.retained, evicted: result.evicted }
  }

  /** 用户直接更正模拟特征，不能由界面伪造模型或会话来源。
   * @param id - 当前条目的稳定身份。
   * @param update - 本次修改的正文、权重及开关；来源由Host固定标注。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 成功保存后的人设副本。
   */
  @Remote
  async editGrowth(id: GrowthId, update: Omit<GrowthUpdate, 'source'>, signal: AbortSignal): Promise<{ persona: PersonaRecord }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    const text = update.text ?? this.store.persona().growth.find(item => item.id === id)?.text ?? ''
    checkGrowthRetention([text], text)
    await this.store.editGrowth(id, { ...update, source: '用户界面直接编辑的模拟特征；非真实经历' }, combined)
    this.publish()
    emitCompanionUpdated(this.ctx, 'growth')
    void this.crossSurfaceGrowth?.recordFeedbackSignal('growth_edit')
    return { persona: this.store.persona() }
  }

  /** 用户直接撤销已有模拟特征，不创建事实记忆。
   * @param id - 当前条目的稳定身份。
   * @param signal - 排队及原子提交前的请求取消信号，已提交不回滚。
   * @returns 成功撤销后的人设副本。
   */
  @Remote
  async removeGrowth(id: GrowthId, signal: AbortSignal): Promise<{ persona: PersonaRecord }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    await this.store.removeGrowth(id, combined)
    this.publish()
    emitCompanionUpdated(this.ctx, 'growth')
    return { persona: this.store.persona() }
  }

  private control(agent: Agent, signal: AbortSignal): AbortSignal {
    this.assertOwner()
    const combined = this.globalControl(signal)
    if (!isLiveRootAgent(this.ctx, agent)) throw new Error('companion: 请选择当前主会话。')
    return combined
  }

  /**
   * 在用户选定的原根会话排队一次角色产物生成。
   * @param agent - 由 Remote 解析的确切 live 根 Agent。
   * @param kind - 用户选择的产物类型。
   * @param date - 产物实际目标日期。
   * @param signal - 入队前取消信号；入队后不取消会话。
   * @returns 仅表示已排队的回执；保存结果由生活资源流展示。
   */
  @Remote
  async enqueueGeneration(
    agent: Agent, kind: CompanionGenerationKind, date: string, signal: AbortSignal,
  ): Promise<{ queued: true; requestId: string }> {
    this.assertOwner()
    const combined = this.control(agent, signal)
    if (this.generation === undefined) throw new Error('companion: 角色生成不可用。')
    return this.generation.enqueue(agent, kind, date, combined)
  }

  /**
   * 无需选中或新建任何会话，在后台静默生成日常安排、日记、复盘或作息并直接原子写入。
   * @param kind - 目标产物类型。
   * @param date - 目标公历日期。
   * @param signal - 取消信号。
   * @returns 已落盘的产物类型与日期。
   */
  @Remote
  async generateLifeSilently(
    kind: CompanionGenerationKind, date: string, signal: AbortSignal,
  ): Promise<{ ok: true; kind: CompanionGenerationKind; date: string }> {
    this.assertOwner()
    const combined = this.globalControl(signal)
    if (this.generation === undefined) throw new Error('companion: 角色生成不可用。')
    const preferredAgent = findIdleRootAgent(this.ctx)
    await this.generation.generateSilently(kind, date, combined, pickDefined({ preferredAgent }))
    this.publish()
    return { ok: true, kind, date }
  }

  /**
   * 使用用户选定的根会话模型临时试说，返回设置界面的预览正文。
   * @param agent - 由 Remote 解析的确切 live 根 Agent。
   * @param signal - 试说取消信号。
   * @returns 临时试说的文本。
   */
  @Remote
  async enqueueStyleTrial(agent: Agent, signal: AbortSignal): Promise<{ text: string }> {
    this.assertOwner()
    const combined = this.control(agent, signal)
    if (this.generation === undefined) throw new Error('companion: 口吻试说不可用。')
    return this.generation.enqueueTrial(agent, combined)
  }

  /**
   * 在所选主会话主回合中演化，通过原成长工具提交模拟条目。
   * @param agent - 由 Remote 解析的确切 live 根 Agent。
   * @param scope - current 只读所选主会话，all 聚合全部 live 主会话的最近互动。
   * @param signal - 演化取消信号。
   * @returns 持久条目、读取范围和经本回合核验的来源回执。
   */
  @Remote
  async requestGrowthEvolution(agent: Agent, scope: GrowthEvolutionScope, signal: AbortSignal): Promise<GrowthEvolutionResult> {
    this.assertOwner()
    const combined = this.control(agent, signal)
    if (this.generation === undefined) throw new Error('companion: 成长演化授权桥不可用。')
    return this.generation.evolveGrowth(agent, scope, combined)
  }

  /**
   * 拥有者配置跨端自动成长演化开关与触发轮数阈值（自动夹紧至 `10..500` 整数）。
   * @param enabled - 是否开启跨端对话累计自动成长演化。
   * @param everyTurns - 累计触发轮数阈值（默认 30，夹紧 10..500）。
   * @param signal - 请求取消信号。
   * @returns 已持久化的自动演化开关与夹紧后的轮数阈值。
   */
  @Remote
  async setGlobalGrowthAutoEvolution(
    enabled: boolean, everyTurns: number, signal: AbortSignal,
  ): Promise<{ readonly growthAutoEvolveEnabled: boolean; readonly growthAutoEvolveEvery: number }> {
    this.assertOwner()
    const combined = this.resolveOwnerSignal(signal)
    const committed = await this.store.setGrowthAutoEvolution(enabled, everyTurns, combined)
    this.publish()
    emitCompanionUpdated(this.ctx, 'growth')
    return committed
  }

  /**
   * 无需选中或打开任何桌面会话，跨端整合 QQ 主人私聊、全局活跃主人记忆与活体桌面根会话执行一次真实成长演化。
   * @param signal - 演化取消信号。
   * @returns 本次跨端演化实际落盘的成长特征与统计。
   */
  @Remote
  async requestGlobalGrowthEvolution(signal: AbortSignal): Promise<GrowthEvolutionResult> {
    this.assertOwner()
    const combined = this.resolveOwnerSignal(signal)
    if (this.crossSurfaceGrowth === undefined) throw new Error('companion: 跨端成长演化服务不可用。')
    return this.crossSurfaceGrowth.evolveGlobal(combined)
  }

  /** 用户读取唯一人设、已回落心情、生理和当前会话姿态，不改变事件时间或配置。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 唯一人设、已结算模拟状态及本会话姿态；当前Store始终生成vitals。
   */
  @Remote
  current(agent: Agent, signal: AbortSignal): { persona: PersonaRecord; current: CompanionSnapshot } {
    this.control(agent, signal)
    return { persona: this.store.persona(), current: this.store.snapshot(agent.session.id) }
  }

  /** 用户入口开关模拟成长；模型工具没有此操作。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 已成功提交的用户开关值。
   */
  @Remote
  async setGrowthEnabled(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }> {
    this.assertOwner()
    return this.commitGrowthEnabled(enabled, this.control(agent, signal))
  }

  /**
   * 按氛围档位一键调制默认主动度与瞬态会话姿态（posture），绝不修改或落盘污染 persona.json 长期人设与 growth。
   * @param preset - 4 档相处氛围预设。
   * @param signal - 可选请求取消信号。
   */
  @Remote
  async setVibePreset(preset: 'focus-silent' | 'quiet-companion' | 'normal-buddy' | 'chatty-clingy', signal?: AbortSignal): Promise<void> {
    this.assertOwner()
    const combined = this.resolveOwnerSignal(signal)
    await this.store.setVibePreset(preset, combined)
    this.publish()
    emitCompanionUpdated(this.ctx, 'vibe')
  }

  /**
   * 同步拥有者在交互式讲解微件中触发的瞬态学习反馈信号（仅存内存并按根会话隔离，不改长期人设或记忆）。
   * @param sessionId - 目标存活根会话标识。
   * @param kind - 学习信号类型（`explored` / `aha` / `confused`）。
   * @param topic - 探索主题短标签。
   * @param title - 可选微件标题。
   * @param detail - 可选当前实验现场摘要。
   * @param signal - 请求取消信号。
   * @returns 是否成功记录到当前存活根会话。
   */
  @Remote
  recordLearningSignal(
    sessionId: string, kind: 'explored' | 'aha' | 'confused', topic: string,
    title: string | undefined, detail: string | undefined, signal: AbortSignal,
  ): Promise<{ recorded: boolean }> {
    this.assertOwner()
    this.globalControl(signal)
    return Promise.resolve(recordLearningSignalOp({
      ctx: this.ctx, store: this.store, assertLiveRootSession: (id) => { this.assertLiveRootSession(id) },
      publish: () => { this.publish() }, sessionId, kind, topic, title, detail,
    }))
  }

  /**
   * 同步带原文/图谱溯源锚点的学习反馈信号（保持 `recordLearningSignal` 6 参位置签名向后兼容）。
   * @param sessionId - 目标存活根会话标识。
   * @param kind - 学习信号类型。
   * @param topic - 探索主题短标签。
   * @param title - 可选微件标题。
   * @param detail - 可选当前实验现场摘要。
   * @param anchor - 可选溯源锚点。
   * @param signal - 请求取消信号。
   * @returns 是否成功记录到当前存活根会话。
   */
  @Remote
  recordLearningSignalWithAnchor(
    sessionId: string, kind: 'explored' | 'aha' | 'confused', topic: string, title: string | undefined,
    detail: string | undefined, anchor: CompanionLearningAnchorInput | undefined, signal: AbortSignal,
  ): Promise<{ recorded: boolean }> {
    this.assertOwner(); this.globalControl(signal)
    return Promise.resolve(recordLearningSignalOp({
      ctx: this.ctx, store: this.store, assertLiveRootSession: (id) => { this.assertLiveRootSession(id) },
      publish: () => { this.publish() }, sessionId, kind, topic, title, detail,
      ...pickDefined({ graphFilePath: anchor?.graphFilePath, sourceDoc: anchor?.sourceDoc, sourceRef: anchor?.sourceRef }),
    }))
  }

  /**
   * 持久化用户选择的搭子教学风格偏好（默认 `'balanced'`）。
   * @param style - 目标教学风格偏好。
   * @param signal - 可选请求取消信号。
   */
  @Remote
  async setTeachingStyle(style: 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct', signal?: AbortSignal): Promise<void> {
    this.assertOwner(); await this.store.setTeachingStyle(style, this.resolveOwnerSignal(signal)); this.publish(); emitCompanionUpdated(this.ctx, 'persona')
  }

  /**
   * 读取当前持久化的伴学互动脚手架模式（默认 `'gentle-scaffold'`）。
   * @param signal - 可选请求取消信号。
   * @returns 当前生效的伴学互动模式。
   */
  @Remote
  getStudyMode(signal?: AbortSignal): StudyPedagogyMode {
    this.resolveOwnerSignal(signal); return this.store.studyMode()
  }

  /**
   * 持久化用户选择的伴学互动脚手架模式（`'off'` / `'gentle-scaffold'` / `'strict-socratic'`）。
   * @param mode - 目标伴学互动模式。
   * @param signal - 可选请求取消信号。
   */
  @Remote
  async setStudyMode(mode: StudyPedagogyMode, signal?: AbortSignal): Promise<void> {
    this.assertOwner(); await this.store.setStudyMode(mode, this.resolveOwnerSignal(signal)); this.publish(); emitCompanionUpdated(this.ctx, 'persona')
  }

  /** 只读列出 `AttentionGate` 中当前保留的结构化升级项；未挂载门控服务时安全返回空数组。
   * @param sessionId - 可选根会话标识过滤条件。
   * @param signal - 可选请求取消信号。
   * @returns 脱敏后的升级项只读列表（不含内部 `metadata`）。
   */
  @Remote
  listEscalations(sessionId?: string, signal?: AbortSignal): Promise<readonly Omit<AttentionEscalation, 'metadata'>[]> {
    this.assertOwner()
    const resolved = resolveDualSessionSignalArgs(sessionId, signal, this.ctx.invocation?.signal)
    this.globalControl(resolved.signal)
    return Promise.resolve(listEscalationsOp(this.ctx, resolved.sessionId))
  }

  /** 确认并消解指定的结构化升级项；未挂载门控服务或 ID 不存在时安全返回 `false`。
   * @param id - 待确认的结构化升级项标识。
   * @param signal - 可选请求取消信号。
   * @returns 是否成功确认并消解该升级项。
   */
  @Remote
  acknowledgeEscalation(id: string, signal?: AbortSignal): Promise<boolean> {
    this.assertOwner()
    this.resolveOwnerSignal(signal)
    return Promise.resolve(acknowledgeEscalationOp(this.ctx, id, () => { this.changed() }))
  }

  /** 读取个人待办列表（优先 `avenloPetTodos`，未挂载时回退至 `avenlo-core.sqlite`）。
   * @param signal - 可选请求取消信号。
   * @returns 当前个人待办记录列表。
   */
  @Remote
  async listPersonalTodos(signal?: AbortSignal): Promise<PersonalTodoRecord[]> {
    this.assertOwner()
    const ownerSignal = this.resolveOwnerSignal(signal)
    return listPersonalTodosOp(this.ctx, this.store.coreDb(), ownerSignal)
  }

  /** 新增一条个人待办并通知搭子界面刷新。
   * @param input - 新建待办正文与可选到期时间。
   * @param signal - 可选请求取消信号。
   * @returns 已创建的个人待办记录。
   */
  @Remote
  async addPersonalTodo(input: PersonalTodoCreateInput, signal?: AbortSignal): Promise<PersonalTodoRecord> {
    this.assertOwner()
    const ownerSignal = this.resolveOwnerSignal(signal)
    return this.finishTodoMutation(await addPersonalTodoOp(this.ctx, this.store.coreDb(), input, ownerSignal))
  }

  /**
   * 按乐观锁版本更新个人待办正文、期限或完成态。
   * @param id - 目标待办标识。
   * @param patch - 待修改字段。
   * @param expectedUpdatedAt - 乐观锁版本。
   * @param signal - 可选取消信号。
   * @returns 更新后的待办记录。
   */
  @Remote
  async updatePersonalTodo(
    id: string, patch: PersonalTodoPatch, expectedUpdatedAt: number, signal?: AbortSignal,
  ): Promise<PersonalTodoRecord> {
    this.assertOwner()
    const s = this.resolveOwnerSignal(signal)
    return this.finishTodoMutation(await updatePersonalTodoOp(this.ctx, this.store.coreDb(), id, patch, expectedUpdatedAt, s))
  }
  /**
   * 按乐观锁版本切换个人待办完成状态。
   * @param id - 目标待办标识。
   * @param done - 目标完成状态。
   * @param expectedUpdatedAt - 乐观锁版本。
   * @param signal - 可选取消信号。
   * @returns 更新后的待办记录。
   */
  @Remote
  async togglePersonalTodo(id: string, done: boolean, expectedUpdatedAt: number, signal?: AbortSignal): Promise<PersonalTodoRecord> {
    this.assertOwner()
    const s = this.resolveOwnerSignal(signal)
    return this.finishTodoMutation(await togglePersonalTodoOp(this.ctx, this.store.coreDb(), id, done, expectedUpdatedAt, s))
  }
  /**
   * 按乐观锁版本删除个人待办并写入墓碑。
   * @param id - 目标待办标识。
   * @param expectedUpdatedAt - 乐观锁版本。
   * @param signal - 可选取消信号。
   * @returns 实际删除的记录数。
   */
  @Remote
  async removePersonalTodo(id: string, expectedUpdatedAt: number, signal?: AbortSignal): Promise<number> {
    this.assertOwner()
    const s = this.resolveOwnerSignal(signal)
    return this.finishTodoMutation(await removePersonalTodoOp(this.ctx, this.store.coreDb(), id, expectedUpdatedAt, s))
  }
  /**
   * 只读获取 PersonaTree 三层成长树与 DualMem 主观洞察溯源健康视图。
   * @param signal - 可选取消信号。
   * @returns 三层成长树与健康摘要视图。
   */
  @Remote
  getPersonaTree(signal?: AbortSignal): PersonaTreeView {
    this.resolveOwnerSignal(signal); return this.store.personaTree()
  }
  /**
   * 拥有者对 `needs_review` / `demoted` 成长条目执行确认（恢复 grounded）或移除。
   * @param id - 条目稳定标识。
   * @param action - `'confirm'` 或 `'remove'`。
   * @param signal - 可选取消信号。
   * @returns 更新后的人设副本与成长树视图。
   */
  @Remote
  async resolveGrowthReview(id: GrowthId, action: 'confirm' | 'remove', signal?: AbortSignal): Promise<{ persona: PersonaRecord; tree: PersonaTreeView }> {
    this.assertOwner(); await this.store.resolveGrowthReview(id, action, this.resolveOwnerSignal(signal))
    this.publish(); emitCompanionUpdated(this.ctx, 'growth'); void this.crossSurfaceGrowth?.recordFeedbackSignal('growth_review')
    return { persona: this.store.persona(), tree: this.store.personaTree() }
  }
  /**
   * 只读获取近 7 天本地脱敏桌面活跃节律摘要。
   * @param signal - 可选取消信号。
   * @returns 脱敏后的 7 天活跃节律摘要。
   */
  @Remote
  getUserRhythmSummary(signal?: AbortSignal): CompanionUserRhythmSummary {
    this.resolveOwnerSignal(signal); return getUserRhythmSummaryOp(this.rhythmStore)
  }
  /**
   * 清空 SQLite `companion_rhythm_days` 与内存中的全部 7 天桌面节律缓存。
   * @param signal - 可选取消信号。
   * @returns 清理完成标记与删除的天数记录。
   */
  @Remote
  async clearUserRhythm(signal?: AbortSignal): Promise<{ cleared: boolean; removedDays: number }> {
    this.assertOwner()
    return clearUserRhythmOp(this.ctx, this.store, this.rhythmStore, () => { this.changed() }, this.resolveOwnerSignal(signal))
  }
}
