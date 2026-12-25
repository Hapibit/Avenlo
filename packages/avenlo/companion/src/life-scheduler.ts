/** 搭子模拟生活的全静默事件驱动自主调度器；纳入 `AttentionArbiter` 合并唤醒，绝无盲轮询空转。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AttentionArbiterService } from './attention-arbiter.ts'
import { CompanionGenerationFailure } from './generation.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import type { LifeSchedulerSnapshot } from './life-store.ts'
import { normalizeAutoScheduleSettings, periodKey } from './life.ts'
import type { LifeSettings } from './life.ts'
import {
  awaitWithAbortSignal,
  extractConfigCredentialError,
  GENERATION_KIND_BY_SLOT,
  inspectSilentModelAvailability,
  isDesktopDndActive,
  isSilentModelAvailable,
  isSlotEnabled,
  isVoiceCallActive,
  nextBackoffEntry,
  nextLocalDay,
  readSilentModelKey,
  type SilentConfigIssue,
} from './life-scheduler-probes.ts'
import {
  extractReasoningModelCapabilities,
  readDefaultModelSelectionService,
  readLlmService,
  readMemoryConsolidateService,
} from './service-contracts.ts'
import {
  buildDueScheduleCandidates,
  collectDreamCandidateIds,
  computeNextLifeWakeupAt,
  DEFAULT_DREAM_ESTIMATED_TOKENS,
  extractDreamBilledTokens,
  LifeSchedulerTelemetry,
  MAX_DREAM_RETRY_ATTEMPTS,
  NIGHTLY_DIARY_DREAM_RESERVED_TOKENS,
  nextLocalMidnight,
  NON_LLM_DREAM_SKIP_REASONS,
  RETRYABLE_DREAM_SKIP_REASONS,
  shouldDeferSlotForNightlyBudget,
  type CompanionScheduleSkipReason,
  type CompanionScheduleSlot,
  type CompanionScheduleTriggerResult,
  type ScheduleRetryBackoffEntry,
} from './life-scheduler-status.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionGenerationKind, CompanionLifeSchedulerStatus } from './types.ts'
import {
  awaitWithTimeout,
  DEFAULT_SILENT_GENERATION_TIMEOUT_MS,
  isRecord,
  localDay,
  pickDefined,
  raceAbortSignal,
  readMemorySessionLens,
  resolvePositiveTimeoutMs,
} from './shared.ts'

export { COMPANION_SCHEDULE_PREFIX } from './life-scheduler-probes.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
     * @param info - Committed root Session identity and generated artifact kind.
     * @mode emit
     */
    'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
  }
}

export type {
  CompanionScheduleSkipReason,
  CompanionScheduleSlot,
  CompanionScheduleTriggerResult,
} from './life-scheduler-status.ts'

const TRANSIENT_CHECK_COOLDOWN_MS = 60_000

/**
 * 管理搭子模拟生活的全静默后台调度与守卫，同时自动清理历史残留的 `avenlo-companion:` 显式定时任务。
 * 默认开启（用户显式设为 `false` 时关闭）；所有 5 个生活槽位统一通过后台静默生成落盘，绝不向任何会话投递提醒或新建会话。
 */
export class CompanionLifeScheduler {
  private queue: Promise<void> = Promise.resolve()
  private inFlightSync = false
  private inFlightCheck = false
  private inFlightCheckPromise: Promise<void> | undefined
  private disposeTask: Promise<void> | undefined
  private pendingSyncBatch: PromiseWithResolvers<void> | undefined
  private suppressedConfigError: {
    readonly day: string
    readonly modelKey: string
    readonly signature: string
    readonly message: string
    readonly deferUntil: number
  } | undefined
  private readonly telemetry = new LifeSchedulerTelemetry()
  private readonly warnedConfigSignatures = new Set<string>()
  private readonly lastSessionActivityAt = new Map<SessionId, number>()
  private readonly pendingDreamSessions = new Set<string>()
  private readonly silentTriggeredSlots = new Set<string>()
  private readonly coalescedTriggers = new Map<string, Promise<CompanionScheduleTriggerResult>>()
  private readonly activeSlotGenerating = new Map<string, Promise<boolean>>()
  private readonly silentCheckGeneratedKeys = new WeakMap<Promise<void>, Set<string>>()
  private readonly listeners: (() => void)[] = []
  private readonly lastDreamDayBySession = new Map<string, string>()
  private readonly dreamInFlightSessions = new Set<string>()
  private readonly activeDreamPromises = new Set<Promise<void>>()
  private readonly dreamRetryBySession = new Map<string, ScheduleRetryBackoffEntry>()
  private readonly slotFailureCooldowns = new Map<CompanionScheduleSlot, ScheduleRetryBackoffEntry>()
  private lastPrunedDay = ''
  private bootGraceUntil = Date.now() + 5 * 60_000
  private checkCooldownUntil = 0
  private readonly explicitArbiter: AttentionArbiterService | undefined
  private readonly onBackgroundGrowthSync: (() => Promise<void> | void) | undefined
  private unregisterWakeup: (() => void) | undefined
  private disposed = false
  private readonly disposeController = new AbortController()
  private readonly silentTimeoutMs: number
  private readonly disposeTimeoutMs: number
  private readonly dreamTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly onAbort = (): void => {
    void this.dispose()
  }

  constructor(
    private readonly ctx: Context,
    private readonly store: CompanionStore,
    private readonly generation: CompanionGenerationBridge,
    private readonly lifetime: AbortSignal,
    private readonly onPublish?: () => void,
    options: {
      readonly silentTimeoutMs?: number
      readonly disposeTimeoutMs?: number
      readonly arbiter?: AttentionArbiterService
      readonly onBackgroundGrowthSync?: () => Promise<void> | void
    } = {},
  ) {
    this.explicitArbiter = options.arbiter
    this.onBackgroundGrowthSync = options.onBackgroundGrowthSync
    this.silentTimeoutMs = resolvePositiveTimeoutMs(options.silentTimeoutMs, DEFAULT_SILENT_GENERATION_TIMEOUT_MS)
    this.disposeTimeoutMs = resolvePositiveTimeoutMs(
      options.disposeTimeoutMs,
      Math.min(this.silentTimeoutMs + 100, 5_000),
    )
    if (lifetime.aborted) {
      this.disposed = true
      this.disposeController.abort(new Error('companion: life scheduler disposed'))
      return
    }
    this.listeners.push(
      ctx.on('session/event', (session, event) => {
        this.lastSessionActivityAt.set(session.id, event.time)
        if (event.type === 'turn/end') {
          if (this.pendingDreamSessions.delete(session.id)) {
            this.scheduleDreamAfterSettle(session.id)
          }
          for (const pendingId of [...this.pendingDreamSessions]) {
            if (pendingId.startsWith('avenlo-pet:')) {
              this.pendingDreamSessions.delete(pendingId)
              this.scheduleDreamAfterSettle(pendingId)
            }
          }
        }
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('session/disposed', (session) => {
        this.lastSessionActivityAt.delete(session.id)
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('agent/created', ({ agent }) => {
        if (!this.isRootAgent(agent)) return
        this.handleRootAgentLifecycle(agent)
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('agent/disposed', ({ agent }) => {
        if (!this.isRootAgent(agent)) return
        this.handleRootAgentLifecycle()
      }, { global: true }),
    )
    this.listeners.push(
      generation.onScheduledCommit((info) => {
        if (!this.isInactive()) {
          this.ctx.emit('avenlo/companion-life-generated', info)
          if (info.kind === 'diary') {
            this.telemetry.recordDiaryDate(localDay(Date.now()))
            const activeSessionId = info.sessionId.trim().length > 0
              ? info.sessionId
              : this.resolveDreamSessionId('')
            const root = activeSessionId.length > 0
              ? this.liveRoots().find(candidate => candidate.session.id === activeSessionId)
              : undefined
            const idleNow = root === undefined || this.isRootIdle(root)
            if (idleNow) {
              this.scheduleDreamAfterSettle(activeSessionId)
            } else {
              this.pendingDreamSessions.add(activeSessionId)
            }
            const memoryConsolidate = readMemoryConsolidateService(this.ctx)
            if (memoryConsolidate !== undefined && typeof memoryConsolidate.listPendingPetSessionIds === 'function') {
              try {
                const rawPetIds: unknown = memoryConsolidate.listPendingPetSessionIds()
                if (Array.isArray(rawPetIds)) {
                  const hasIdleRoot = this.liveRoots().some(candidate => this.isRootIdle(candidate))
                  for (const petSid of rawPetIds) {
                    if (typeof petSid !== 'string' || petSid.trim().length === 0) continue
                    if (hasIdleRoot) this.scheduleDreamAfterSettle(petSid)
                    else this.pendingDreamSessions.add(petSid)
                  }
                }
              } catch (error) {
                this.ctx.logger.debug('companion: listPendingPetSessionIds on commit skipped: %s', error)
              }
            }
          }
        }
      }),
    )
    const arbiter = this.resolveArbiter()
    if (arbiter !== undefined) {
      this.unregisterWakeup = arbiter.registerWakeupTask(
        'companion-life',
        nowMs => this.computeNextWakeupAt(nowMs),
        nowMs => this.runSilentBackgroundCheck(nowMs),
      )
    }
    lifetime.addEventListener('abort', this.onAbort, { once: true })
  }

  private resolveArbiter(): AttentionArbiterService | undefined {
    return this.explicitArbiter ?? this.ctx.get('avenloAttentionArbiter')
  }

  /**
   * 计算搭子模拟生活后台调度下一次需要唤醒的精确时间戳（毫秒）；
   * 当自动调度关闭、处于静默或今日全槽位已配置抑制时返回 `null`（零定时器空转）。
   */
  computeNextWakeupAt(nowMs = Date.now()): number | null {
    if (this.isInactive()) return null
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    const today = localDay(safeNow)
    const tomorrow = nextLocalDay(safeNow)
    const overview = this.store.lifeSchedulerSnapshot(today, tomorrow)
    const { autoScheduleEnabled } = normalizeAutoScheduleSettings(overview.settings)
    if (!autoScheduleEnabled || this.store.silent() || this.store.currentVibePreset() === 'focus-silent') return null
    const configDeferUntil =
      this.suppressedConfigError !== undefined && this.suppressedConfigError.day === today
        ? this.suppressedConfigError.deferUntil
        : 0
    return computeNextLifeWakeupAt({
      safeNow, today, tomorrow, overview,
      slotFailureCooldowns: this.slotFailureCooldowns,
      dreamRetryBySession: this.dreamRetryBySession,
      checkCooldownUntil: Math.max(this.checkCooldownUntil, configDeferUntil),
      bootGraceUntil: this.bootGraceUntil,
    })
  }

  /** 拥有者显式开启自动调度后解除冷启动静默保护期，允许立即可调度。 */
  clearBootGrace(): void {
    this.bootGraceUntil = 0
  }

  /** 读取后台生活调度器的只读运行遥测状态（诚实反映开关、保护期、守卫原因、错误与下次唤醒时刻）。 */
  status(nowMs = Date.now()): CompanionLifeSchedulerStatus {
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
    const today = localDay(safeNow)
    const overview = this.store.lifeSchedulerSnapshot(today, null)
    const { autoScheduleEnabled, autoScheduleSessionId } = normalizeAutoScheduleSettings(overview.settings)
    const focusLevel = this.resolveArbiter()?.getFocusLevel(safeNow)
    const dndActive = isDesktopDndActive(this.ctx)
      || focusLevel === 'DND_OR_CALL'
      || this.isAnyVoiceActive(autoScheduleSessionId)
    return this.telemetry.snapshot({
      nowMs: safeNow,
      autoEnabled: autoScheduleEnabled,
      silentMode: this.store.silent() || this.store.currentVibePreset() === 'focus-silent',
      bootGraceUntil: this.bootGraceUntil,
      dndActive,
      l0FocusActive: focusLevel === 'L0_CODING_FLOW',
      persistedLatestDiaryDate: this.store.latestDiaryDate(),
      hasDiaryToday: overview.hasDiaryForDate(today),
      latestDreamDay: this.dreamConsolidatedDay() ?? null,
      nextWakeupAt: this.computeNextWakeupAt(safeNow),
    })
  }

  private deferCheckUntil(targetAt: number): void {
    if (Number.isFinite(targetAt) && targetAt > this.checkCooldownUntil) {
      this.checkCooldownUntil = targetAt
    }
  }

  private createSilentSignal(): { readonly signal: AbortSignal; readonly timeoutSignal: AbortSignal } {
    const timeoutSignal = AbortSignal.timeout(this.silentTimeoutMs)
    return {
      timeoutSignal,
      signal: AbortSignal.any([this.lifetime, this.disposeController.signal, timeoutSignal]),
    }
  }

  private isInactive(): boolean {
    return this.disposed || this.lifetime.aborted
  }

  private isRootAgent(agent: Agent): boolean {
    return agent.session.id === agent.id && agent.session.header.origin !== 'subagent'
  }

  private handleRootAgentLifecycle(createdAgent?: Agent): void {
    if (this.isInactive()) return
    if (this.suppressedConfigError !== undefined) {
      const { autoScheduleSessionId } = normalizeAutoScheduleSettings(this.store.lifeSettings())
      const preferredAgent = this.resolvePreferredAgent(autoScheduleSessionId)
        ?? (createdAgent !== undefined && readMemorySessionLens(this.ctx, createdAgent.session.id) !== 'incognito'
          ? createdAgent
          : undefined)
      const currentModelKey = readSilentModelKey(this.ctx, preferredAgent)
      if (currentModelKey !== this.suppressedConfigError.modelKey) {
        this.suppressedConfigError = undefined
        this.telemetry.clearTransientError()
      }
    }
    this.resolveArbiter()?.rescheduleWakeups()
  }

  private liveRoots(): Agent[] {
    const agents = this.ctx.get('agents')
    if (agents === undefined) return []
    return agents.roots().filter(
      root => agents.get(root.id) === root
        && root.session.id === root.id
        && root.session.header.origin !== 'subagent',
    )
  }

  private findLiveRoot(sessionId: string): Agent | undefined {
    return this.liveRoots().find(root => root.session.id === sessionId)
  }

  private isRootIdle(agent: Agent): boolean {
    return agent.status === 'idle'
      && agent.inbox.nextTurn.length === 0
      && agent.inbox.nextStep.length === 0
  }

  private rootActivityScore(agent: Agent): { readonly updatedAt: number; readonly seq: number } {
    const updatedAt = this.lastSessionActivityAt.get(agent.session.id) ?? agent.session.header.createdAt
    return { updatedAt, seq: Number(agent.session.seq) }
  }

  private selectAutoRoot(options?: { readonly requireIdle?: boolean; readonly expectedAgent?: Agent }): Agent | undefined {
    const roots = this.liveRoots().filter(root => readMemorySessionLens(this.ctx, root.session.id) !== 'incognito')
    if (roots.length === 0) return undefined
    if (options?.expectedAgent !== undefined) {
      return roots.includes(options.expectedAgent) ? options.expectedAgent : undefined
    }
    const idleRoots = roots.filter(root => this.isRootIdle(root))
    const pool = options?.requireIdle === true
      ? idleRoots
      : (idleRoots.length > 0 ? idleRoots : roots)
    if (pool.length === 0) return undefined
    const ranked = pool.map((agent, index) => ({
      agent,
      index,
      score: this.rootActivityScore(agent),
    }))
    ranked.sort((a, b) => (
      b.score.updatedAt - a.score.updatedAt
      || b.score.seq - a.score.seq
      || b.index - a.index
    ))
    return ranked[0]?.agent
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * 设置或会话状态变化后重算 `AttentionArbiter` 的事件驱动下次唤醒时刻；
   * 高频并发触发通过单飞 + dirty 重跑合并排队。
   * @param signal - 可选取消信号。
   */
  sync(signal?: AbortSignal): Promise<void> {
    if (this.isInactive()) {
      return Promise.resolve()
    }
    try {
      signal?.throwIfAborted()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }
    if (this.pendingSyncBatch === undefined) {
      const nextBatch = Promise.withResolvers<void>()
      nextBatch.promise.catch((error: unknown) => {
        this.ctx.logger.debug('companion: pending sync batch rejected before await: %s', error)
      })
      this.pendingSyncBatch = nextBatch
    }
    const batchPromise = this.pendingSyncBatch.promise
    if (!this.inFlightSync) {
      this.inFlightSync = true
      void this.drainSyncBatches()
    }
    return awaitWithAbortSignal(batchPromise, signal)
  }

  private async drainSyncBatches(): Promise<void> {
    try {
      while (this.pendingSyncBatch !== undefined) {
        let capturedBatch: PromiseWithResolvers<void> | undefined
        try {
          await this.serialize(async () => {
            capturedBatch = this.pendingSyncBatch
            this.pendingSyncBatch = undefined
            if (capturedBatch === undefined) return
            await this.performSyncPass()
          })
          capturedBatch?.resolve()
        } catch (error: unknown) {
          const normalized = error instanceof Error ? error : new Error(String(error))
          if (capturedBatch !== undefined) {
            capturedBatch.reject(normalized)
          } else {
            const fallback = this.pendingSyncBatch
            this.pendingSyncBatch = undefined
            fallback.reject(normalized)
          }
        }
      }
    } finally {
      this.inFlightSync = false
    }
  }

  private resolvePreferredAgent(autoScheduleSessionId: string | null): Agent | undefined {
    if (autoScheduleSessionId !== null) {
      const bound = this.findLiveRoot(autoScheduleSessionId)
      if (bound !== undefined && readMemorySessionLens(this.ctx, bound.session.id) !== 'incognito') return bound
    }
    return this.selectAutoRoot({ requireIdle: true }) ?? this.selectAutoRoot({ requireIdle: false })
  }

  private resolveDreamSessionId(sessionId: string): string {
    const trimmed = sessionId.trim()
    if (trimmed.length > 0) return trimmed
    const { autoScheduleSessionId } = normalizeAutoScheduleSettings(this.store.lifeSettings())
    return this.resolvePreferredAgent(autoScheduleSessionId)?.session.id ?? ''
  }

  private performSyncPass(): Promise<void> {
    if (this.isInactive()) return Promise.resolve()
    this.suppressedConfigError = undefined
    this.telemetry.clearSkipState()
    this.checkCooldownUntil = 0
    this.slotFailureCooldowns.clear()
    this.resolveArbiter()?.rescheduleWakeups()
    return Promise.resolve()
  }

  private notifyPublished(): void {
    if (this.isInactive()) return
    try {
      this.onPublish?.()
    } catch (error) {
      // 忽略后台写入触发界面刷新时的发布异常，避免影响主调度流程。
      this.ctx.logger.debug('companion: onPublish notification skipped: %s', error)
    }
  }

  private warnConfigIssueOnce(issue: SilentConfigIssue): void {
    if (this.warnedConfigSignatures.has(issue.signature)) return
    this.warnedConfigSignatures.add(issue.signature)
    console.warn(`companion: 后台生活自动生成已暂停（${issue.signature}）：${issue.message}`)
  }

  private isAnyVoiceActive(sessionId: string | null | undefined, agent?: Agent): boolean {
    return isVoiceCallActive(this.ctx, sessionId ?? undefined)
      || (agent !== undefined && isVoiceCallActive(this.ctx, agent.session.id))
      || isVoiceCallActive(this.ctx)
  }

  private evaluateTriggerGuard(slot: CompanionScheduleSlot):
    | { readonly ok: true; readonly settings: LifeSettings; readonly preferredAgent: Agent | undefined }
    | { readonly ok: false; readonly reason: CompanionScheduleSkipReason } {
    const settings = this.store.lifeSettings()
    const { autoScheduleEnabled, autoScheduleSessionId } = normalizeAutoScheduleSettings(settings)
    if (!autoScheduleEnabled || !isSlotEnabled(slot, settings)) return { ok: false, reason: 'disabled' }
    if (this.store.silent()) return { ok: false, reason: 'silent' }
    if (isDesktopDndActive(this.ctx)) return { ok: false, reason: 'dnd' }
    const preferredAgent = this.resolvePreferredAgent(autoScheduleSessionId)
    if (this.isAnyVoiceActive(autoScheduleSessionId, preferredAgent)) return { ok: false, reason: 'voice-active' }
    return { ok: true, settings, preferredAgent }
  }

  /**
   * 执行一次指定生活槽位的全静默后台触发，若任一运行守卫未满足则静默跳过，绝不向会话发送消息或抛出未捕获异常。
   * @param slot - 待触发的生活槽位。
   * @param now - 可选触发时间戳（毫秒），默认当前系统时间。
   * @returns 本次触发是否实际生成并落盘及对应的跳过原因。
   */
  async trigger(slot: CompanionScheduleSlot, now = Date.now()): Promise<CompanionScheduleTriggerResult> {
    try {
      const safeNow = Number.isFinite(now) ? now : Date.now()
      if (this.isInactive()) return { executed: false, slot, reason: 'disposed' }
      const initialGuard = this.evaluateTriggerGuard(slot)
      if (!initialGuard.ok) return { executed: false, slot, reason: initialGuard.reason }

      const targetDate = slot === 'dayplan' && initialGuard.settings.dayplanHour >= 12 ? nextLocalDay(safeNow) : localDay(safeNow)
      const slotKey = `${slot}:${targetDate}`
      const existing = this.coalescedTriggers.get(slotKey)
      if (existing !== undefined) return await existing

      const run = (async (): Promise<CompanionScheduleTriggerResult> => {
        while (this.inFlightCheckPromise !== undefined) {
          const inflightCheck = this.inFlightCheckPromise
          await Promise.allSettled([inflightCheck])
          if (this.isInactive()) return { executed: false, slot, reason: 'disposed' }
          if (this.silentCheckGeneratedKeys.get(inflightCheck)?.has(slotKey)) return { executed: true, slot }
        }
        if (this.isInactive()) return { executed: false, slot, reason: 'disposed' }
        const activeGen = this.activeSlotGenerating.get(slotKey)
        if (activeGen !== undefined) {
          const succeeded = await activeGen.catch((error: unknown) => {
            this.ctx.logger.debug('companion: prior active slot generation skipped: %s', error)
            return false
          })
          if (this.isInactive()) return { executed: false, slot, reason: 'disposed' }
          if (succeeded) return { executed: true, slot }
        }

        const generating = Promise.withResolvers<boolean>()
        generating.promise.catch((error: unknown) => {
          this.ctx.logger.debug('companion: trigger slot generatingPromise unexpected error: %s', error)
        })
        this.activeSlotGenerating.set(slotKey, generating.promise)
        let generatedOk = false
        try {
          const guard1 = this.evaluateTriggerGuard(slot)
          if (!guard1.ok) return { executed: false, slot, reason: guard1.reason }
          const { signal: triggerSignal, timeoutSignal: triggerTimeout } = this.createSilentSignal()
          const modelReady = await raceAbortSignal(
            isSilentModelAvailable(this.ctx, guard1.preferredAgent, triggerSignal),
            triggerTimeout,
            'companion: trigger model check timed out',
          )
          if (this.isInactive()) return { executed: false, slot, reason: 'disposed' }
          if (!modelReady) return { executed: false, slot, reason: 'model-unavailable' }
          const guard2 = this.evaluateTriggerGuard(slot)
          if (!guard2.ok) return { executed: false, slot, reason: guard2.reason }
          const kind = GENERATION_KIND_BY_SLOT[slot]
          const today = localDay(safeNow)
          const resolvedDate = slot === 'dayplan' && guard2.settings.dayplanHour >= 12 ? nextLocalDay(safeNow) : today
          await this.generation.generateSilently(kind, resolvedDate, triggerSignal, {
            ...pickDefined({ preferredAgent: guard2.preferredAgent }),
            scheduled: true,
            timeoutMs: this.silentTimeoutMs,
          })
          generatedOk = true
          this.slotFailureCooldowns.delete(slot)
          this.telemetry.recordCompleted(safeNow, slot === 'diary' ? resolvedDate : undefined)
          this.notifyPublished()
          return { executed: true, slot }
        } finally {
          if (this.activeSlotGenerating.get(slotKey) === generating.promise) this.activeSlotGenerating.delete(slotKey)
          generating.resolve(generatedOk)
        }
      })().catch((error: unknown): CompanionScheduleTriggerResult => {
        this.ctx.logger.warn('companion: triggerSlot generation enqueue failed (%s): %s', slot, error)
        return { executed: false, slot, reason: 'enqueue-failed' }
      })
        .finally(() => {
          if (this.coalescedTriggers.get(slotKey) === run) {
            this.coalescedTriggers.delete(slotKey)
          }
        })

      this.coalescedTriggers.set(slotKey, run)
      return await run
    } catch (error) {
      this.ctx.logger.warn('companion: triggerSlot await failed (%s): %s', slot, error)
      return { executed: false, slot, reason: 'enqueue-failed' }
    }
  }

  /**
   * 读取最近一次在 diary 完成后触发睡前记忆巩固的本地日历日（可选指定根会话）。
   * @param sessionId - 可选目标会话标识；省略时返回所有会话中最近已巩固日历日。
   * @returns YYYY-MM-DD 日期字符串，尚未触发时为 undefined。
   */
  dreamConsolidatedDay(sessionId?: string): string | undefined {
    if (sessionId !== undefined) {
      return this.lastDreamDayBySession.get(sessionId)
    }
    let latest: string | undefined
    for (const day of this.lastDreamDayBySession.values()) {
      if (latest === undefined || day > latest) {
        latest = day
      }
    }
    return latest
  }

  private scheduleDreamAfterSettle(sessionId: string): void {
    if (this.isInactive()) return
    const key = sessionId.trim()
    const existing = this.dreamTimers.get(key)
    if (existing !== undefined) {
      clearTimeout(existing)
      this.dreamTimers.delete(key)
    }
    const timer = setTimeout(() => {
      if (this.dreamTimers.get(key) === timer) this.dreamTimers.delete(key)
      if (!this.isInactive()) {
        void this.maybeConsolidateDream(sessionId)
      }
    }, 200)
    timer.unref()
    this.dreamTimers.set(key, timer)
  }

  private pruneDailyState(today: string, now = Date.now()): void {
    if (this.lastPrunedDay === today) return
    this.lastPrunedDay = today
    for (const [sid, day] of this.lastDreamDayBySession) {
      if (day !== today) this.lastDreamDayBySession.delete(sid)
    }
    for (const [sid, entry] of this.dreamRetryBySession) {
      if (entry.day !== today) this.dreamRetryBySession.delete(sid)
    }
    for (const [slotKey, entry] of this.slotFailureCooldowns) {
      if (entry.day !== today || now >= entry.nextRetryAt) {
        this.slotFailureCooldowns.delete(slotKey)
      }
    }
    const tomorrow = nextLocalDay(now)
    const weeklyKey = periodKey('weekly', today)
    const monthlyKey = periodKey('monthly', today)
    for (const key of this.silentTriggeredSlots) {
      const keep = key.includes(today)
        || key === `dayplan:${tomorrow}`
        || key === `review-weekly:${weeklyKey}`
        || key === `review-monthly:${monthlyKey}`
      if (!keep) this.silentTriggeredSlots.delete(key)
    }
    if (this.warnedConfigSignatures.size > 64) {
      this.warnedConfigSignatures.clear()
    }
  }

  private maybeConsolidateDream(sessionId: string, now = Date.now()): Promise<boolean> {
    const run = this.executeConsolidateDream(sessionId, now)
    const settled: Promise<void> = run.then(() => undefined, () => undefined)
    this.activeDreamPromises.add(settled)
    void settled.finally(() => {
      this.activeDreamPromises.delete(settled)
    })
    return run
  }

  private async executeConsolidateDream(sessionId: string, now = Date.now()): Promise<boolean> {
    const today = localDay(now)
    this.pruneDailyState(today, now)
    const targetSessionId = this.resolveDreamSessionId(sessionId)
    const retryState = targetSessionId.length > 0 ? this.dreamRetryBySession.get(targetSessionId) : undefined
    const arbiter = this.resolveArbiter()
    const focusLevel = arbiter?.getFocusLevel(now)
    if (
      targetSessionId.length === 0
      || this.dreamInFlightSessions.has(targetSessionId)
      || this.lastDreamDayBySession.get(targetSessionId) === today
      || (retryState !== undefined
        && retryState.day === today
        && (retryState.attempts >= MAX_DREAM_RETRY_ATTEMPTS || now < retryState.nextRetryAt))
      || this.isInactive()
      || this.store.silent()
      || this.store.currentVibePreset() === 'focus-silent'
      || focusLevel === 'L0_CODING_FLOW'
      || focusLevel === 'DND_OR_CALL'
      || isDesktopDndActive(this.ctx)
      || isVoiceCallActive(this.ctx)
      || isVoiceCallActive(this.ctx, targetSessionId)
    ) {
      return false
    }
    const memoryConsolidate = readMemoryConsolidateService(this.ctx)
    if (memoryConsolidate === undefined) {
      return false
    }
    this.dreamInFlightSessions.add(targetSessionId)
    let dreamReservationId: string | undefined
    let dreamDispatched = false
    let dreamSkippedWithoutLlm = false
    let dreamOutcome: unknown
    try {
      if (typeof memoryConsolidate.hasUnconsolidatedCues === 'function') {
        try {
          const hasCues: unknown = memoryConsolidate.hasUnconsolidatedCues(targetSessionId)
          if (hasCues === false) {
            let needsHygiene = false
            if (typeof memoryConsolidate.needsHygieneConsolidation === 'function') {
              try {
                needsHygiene = memoryConsolidate.needsHygieneConsolidation(targetSessionId) === true
              } catch (hygieneProbeError) {
                this.ctx.logger.debug('companion: needsHygieneConsolidation probe skipped: %s', hygieneProbeError)
              }
            }
            if (!needsHygiene) return false
          }
        } catch (probeError) {
          this.ctx.logger.debug('companion: dream precheck probe skipped: %s', probeError)
        }
      }
      if (arbiter !== undefined) {
        const dreamAgent = this.findLiveRoot(targetSessionId) ?? this.resolvePreferredAgent(null)
        const defaultModel = readDefaultModelSelectionService(dreamAgent?.ctx) ?? readDefaultModelSelectionService(this.ctx)
        const selection = defaultModel?.currentSelection()
        const provider = dreamAgent?.options.provider?.trim() || selection?.provider?.trim() || ''
        const modelId = dreamAgent?.options.model?.trim() || selection?.model?.trim() || ''
        const llmSvc = readLlmService(dreamAgent?.ctx) ?? readLlmService(this.ctx)
        if (!provider || !modelId || llmSvc === undefined || typeof llmSvc.resolveModelInfo !== 'function') {
          this.ctx.logger.debug('companion: dream model capability probe unavailable (fail-closed)')
          return false
        }
        let hasReasoningCapability = false
        let reasoningEfforts: readonly string[] = []
        try {
          const { signal: probeSignal } = this.createSilentSignal()
          const info = await Promise.resolve(llmSvc.resolveModelInfo(provider, modelId, probeSignal))
          if (typeof info !== 'object' || info === null) return false
          const caps = extractReasoningModelCapabilities(info)
          hasReasoningCapability = caps.hasReasoningCapability
          reasoningEfforts = caps.reasoningEfforts
        } catch (infoError: unknown) {
          this.ctx.logger.debug('companion: dream resolveModelInfo fail-closed: %s', infoError)
          return false
        }
        const permitNow = Math.max(now, Date.now())
        const permit = arbiter.acquireBackgroundLlmPermit({
          kind: 'memory-dream',
          allowReasoningModels: false,
          modelId,
          hasReasoningCapability,
          reasoningEfforts,
          lens: readMemorySessionLens(this.ctx, targetSessionId),
          estimatedTokens: DEFAULT_DREAM_ESTIMATED_TOKENS,
          nowMs: permitNow,
        })
        if (!permit.allowed) return false
        dreamReservationId = permit.reservationId
      }
      const recordDreamRetry = (): void => {
        const retryNow = Math.max(now, Date.now())
        const retryDay = localDay(retryNow)
        this.dreamRetryBySession.set(
          targetSessionId,
          nextBackoffEntry(this.dreamRetryBySession.get(targetSessionId), retryDay, retryNow, [5, 5, 15, 30]),
        )
        this.resolveArbiter()?.rescheduleWakeups(retryNow)
      }
      try {
        const { signal: dreamSignal, timeoutSignal: dreamTimeout } = this.createSilentSignal()
        dreamDispatched = true
        const outcome: unknown = await raceAbortSignal(
          Promise.resolve(memoryConsolidate.consolidateDream(targetSessionId, today, dreamSignal)),
          dreamTimeout,
          'companion: dream memory consolidation timed out',
        )
        dreamOutcome = outcome
        const skippedReason = isRecord(outcome) ? outcome['skippedReason'] : undefined
        if (typeof skippedReason === 'string' && RETRYABLE_DREAM_SKIP_REASONS.has(skippedReason)) {
          if (NON_LLM_DREAM_SKIP_REASONS.has(skippedReason)) dreamSkippedWithoutLlm = true
          recordDreamRetry()
          return false
        }
        if (skippedReason === 'already-dreamed-today') dreamSkippedWithoutLlm = true
        this.lastDreamDayBySession.set(targetSessionId, today)
        this.dreamRetryBySession.delete(targetSessionId)
        this.telemetry.recordDreamDate(today)
        return true
      } catch (dreamError) {
        recordDreamRetry()
        this.ctx.logger.warn(
          `companion: dream memory consolidation failed: ${dreamError instanceof Error ? dreamError.message : String(dreamError)}`,
        )
        return false
      }
    } finally {
      if (arbiter !== undefined && dreamReservationId !== undefined) {
        const settleNow = Math.max(now, Date.now())
        if (!dreamDispatched || dreamSkippedWithoutLlm) {
          arbiter.releaseBackgroundLlmPermit?.(dreamReservationId, settleNow)
        } else {
          arbiter.recordBackgroundLlmUsage(extractDreamBilledTokens(dreamOutcome), settleNow, dreamReservationId)
        }
      }
      this.dreamInFlightSessions.delete(targetSessionId)
    }
  }

  /**
   * 后台静默时钟检查：无论是否打开聊天会话，均按当前时间窗口与开关在后台静默生成 5 项生活产物，绝不向任何会话发消息。
   * 同时间仅允许单飞检查执行；每个槽位落盘前重读最新生活设置与目标状态，避免并发串行覆写与无效错误死循环。
   * @param now - 可选当前毫秒时间戳。
   */
  runSilentBackgroundCheck(now = Date.now()): Promise<void> {
    const safeNow = Number.isFinite(now) ? now : Date.now()
    if (this.isInactive()) return Promise.resolve()
    if (this.inFlightCheck && this.inFlightCheckPromise !== undefined) {
      return this.inFlightCheckPromise
    }
    this.inFlightCheck = true
    const generatedKeys = new Set<string>()
    const run = this.executeSilentBackgroundCheck(safeNow, generatedKeys).finally(() => {
      if (this.inFlightCheckPromise === run) {
        this.inFlightCheckPromise = undefined
        this.inFlightCheck = false
      }
    })
    this.silentCheckGeneratedKeys.set(run, generatedKeys)
    this.inFlightCheckPromise = run
    return run
  }

  private async executeSilentBackgroundCheck(safeNow: number, generatedKeys: Set<string>): Promise<void> {
    if (this.isInactive()) return
    this.telemetry.markRun(safeNow)
    if (this.onBackgroundGrowthSync !== undefined) {
      void Promise.resolve(this.onBackgroundGrowthSync()).catch((error: unknown) => {
        this.ctx.logger.debug('companion: background growth turn sync skipped: %s', error)
      })
    }
    const today = localDay(safeNow)
    const tomorrow = nextLocalDay(safeNow)
    this.pruneDailyState(today, safeNow)
    const overview = this.store.lifeSchedulerSnapshot(today, tomorrow)
    const settings = overview.settings
    const { autoScheduleEnabled, autoScheduleSessionId } = normalizeAutoScheduleSettings(settings)
    const focusLevel = this.resolveArbiter()?.getFocusLevel(safeNow)
    if (!autoScheduleEnabled) { this.telemetry.recordSkip('disabled', safeNow); return }
    if (this.store.silent() || this.store.currentVibePreset() === 'focus-silent') {
      this.telemetry.recordSkip('silent_mode', safeNow); return
    }
    if (isDesktopDndActive(this.ctx) || focusLevel === 'DND_OR_CALL') {
      this.telemetry.recordSkip('dnd', safeNow); this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS); return
    }
    if (focusLevel === 'L0_CODING_FLOW') {
      this.telemetry.recordSkip('l0_focus', safeNow); this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS); return
    }
    const preferredAgent = this.resolvePreferredAgent(autoScheduleSessionId)
    if (this.isAnyVoiceActive(autoScheduleSessionId, preferredAgent)) {
      this.telemetry.recordSkip('dnd', safeNow); this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS); return
    }
    const initialModelKey = readSilentModelKey(this.ctx, preferredAgent)
    if (this.suppressedConfigError !== undefined) {
      if (this.suppressedConfigError.day === today && this.suppressedConfigError.modelKey === initialModelKey) {
        this.suppressedConfigError = {
          ...this.suppressedConfigError,
          deferUntil: Math.max(this.suppressedConfigError.deferUntil, nextLocalMidnight(safeNow)),
        }
        this.telemetry.recordSkip('model_error', safeNow, this.suppressedConfigError.message)
        return
      }
      this.suppressedConfigError = undefined
    }
    const { signal: checkModelSignal, timeoutSignal: checkModelTimeout } = this.createSilentSignal()
    const modelCheck = await raceAbortSignal(
      inspectSilentModelAvailability(this.ctx, preferredAgent, checkModelSignal),
      checkModelTimeout,
      'companion: silent model availability check timed out',
    )
    if (!modelCheck.available) {
      if (modelCheck.issue !== undefined) {
        this.warnConfigIssueOnce(modelCheck.issue)
        this.suppressedConfigError = {
          day: today,
          modelKey: modelCheck.modelKey,
          signature: modelCheck.issue.signature,
          message: modelCheck.issue.message,
          deferUntil: nextLocalMidnight(safeNow),
        }
        this.telemetry.recordSkip('model_error', safeNow, modelCheck.issue.message)
        return
      } else if (preferredAgent === undefined && readDefaultModelSelectionService(this.ctx) === undefined) {
        this.telemetry.recordSkip('no_idle_session', safeNow)
      } else {
        this.telemetry.recordSkip('model_error', safeNow, '默认模型当前不可用')
      }
      this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS)
      return
    }
    this.telemetry.clearTransientError()

    const hour = new Date(safeNow).getHours()

    type SlotOutcome = 'proceed' | 'abort-config' | 'abort-budget' | 'skip-budget'
    let lastSlotError: unknown
    let lastBudgetError: unknown
    let abortedByBudget = false
    const recordSlotFailureCooldown = (slot: CompanionScheduleSlot): void => {
      this.slotFailureCooldowns.set(slot, nextBackoffEntry(this.slotFailureCooldowns.get(slot), today, safeNow, [5, 15, 30, 60]))
    }
    const maybeSilent = async (
      slot: CompanionScheduleSlot,
      marker: string,
      kind: CompanionGenerationKind,
      targetDate: string,
      isStillDue: (latestOverview: LifeSchedulerSnapshot, latestSettings: LifeSettings) => boolean,
    ): Promise<SlotOutcome> => {
      if (this.silentTriggeredSlots.has(marker)) return 'proceed'
      const cooldown = this.slotFailureCooldowns.get(slot)
      if (cooldown !== undefined && cooldown.day === today && safeNow < cooldown.nextRetryAt) {
        return 'proceed'
      }
      const slotKey = `${slot}:${targetDate}`
      const inflightTrigger = this.activeSlotGenerating.get(slotKey)
      if (inflightTrigger !== undefined) {
        const succeeded = await inflightTrigger.catch((error: unknown) => {
          this.ctx.logger.debug('companion: inflight silent slot trigger skipped: %s', error)
          return false
        })
        if (succeeded) {
          this.silentTriggeredSlots.add(marker)
          generatedKeys.add(slotKey)
        }
        return 'proceed'
      }
      const latestOverview = this.store.lifeSchedulerSnapshot(today, tomorrow)
      const latestSettings = latestOverview.settings
      const latestAuto = normalizeAutoScheduleSettings(latestSettings)
      if (
        this.isInactive() || !latestAuto.autoScheduleEnabled || !isSlotEnabled(slot, latestSettings)
        || this.store.silent() || !isStillDue(latestOverview, latestSettings)
      ) {
        return 'proceed'
      }
      if (isDesktopDndActive(this.ctx)) {
        this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS)
        return 'proceed'
      }
      const latestAgent = this.resolvePreferredAgent(latestAuto.autoScheduleSessionId)
      if (this.isAnyVoiceActive(latestAuto.autoScheduleSessionId, latestAgent)) {
        this.deferCheckUntil(safeNow + TRANSIENT_CHECK_COOLDOWN_MS)
        return 'proceed'
      }
      const latestModelKey = readSilentModelKey(this.ctx, latestAgent)
      if (
        this.suppressedConfigError !== undefined
        && this.suppressedConfigError.day === today
        && this.suppressedConfigError.modelKey === latestModelKey
      ) return 'abort-config'
      const budget = this.resolveArbiter()?.getBackgroundLlmBudget(safeNow)
      if (shouldDeferSlotForNightlyBudget({
        slot, diaryEnabled: latestSettings.diaryEnabled, hasDiaryToday: latestOverview.hasDiaryForDate(today), budget,
      })) {
        this.ctx.logger.debug('companion: deferring %s to preserve %d tokens for diary/dream', slot, NIGHTLY_DIARY_DREAM_RESERVED_TOKENS)
        this.slotFailureCooldowns.set(slot, { day: today, attempts: 1, nextRetryAt: nextLocalMidnight(safeNow) })
        return 'skip-budget'
      }
      this.silentTriggeredSlots.add(marker)
      let settleGenerating: ((succeeded: boolean) => void) | undefined
      const generatingPromise = new Promise<boolean>((resolve) => { settleGenerating = resolve })
      generatingPromise.catch((error: unknown) => { this.ctx.logger.debug('companion: silent check generatingPromise unexpected error: %s', error) })
      this.activeSlotGenerating.set(slotKey, generatingPromise)
      let generatedOk = false
      try {
        const { signal: slotSignal } = this.createSilentSignal()
        await this.generation.generateSilently(kind, targetDate, slotSignal, {
          ...pickDefined({ preferredAgent: latestAgent }),
          scheduled: true,
          timeoutMs: this.silentTimeoutMs,
        })
        generatedOk = true
        this.slotFailureCooldowns.delete(slot)
        generatedKeys.add(slotKey)
        if (slot === 'diary') this.telemetry.recordDiaryDate(targetDate)
        this.notifyPublished()
        return 'proceed'
      } catch (error: unknown) {
        this.silentTriggeredSlots.delete(marker)
        const issue = extractConfigCredentialError(error)
        if (issue !== undefined) {
          this.warnConfigIssueOnce(issue)
          this.suppressedConfigError = {
            day: today,
            modelKey: latestModelKey,
            signature: issue.signature,
            message: issue.message,
            deferUntil: nextLocalMidnight(safeNow),
          }
          this.telemetry.recordSkip('model_error', safeNow, issue.message)
          return 'abort-config'
        }
        if (error instanceof CompanionGenerationFailure && error.code === 'DAILY_BUDGET_EXCEEDED') {
          if (slot !== 'diary') {
            this.ctx.logger.debug('companion: non-critical slot %s skipped on DAILY_BUDGET_EXCEEDED; continuing for diary/dream', slot)
            this.slotFailureCooldowns.set(slot, { day: today, attempts: 1, nextRetryAt: nextLocalMidnight(safeNow) })
            lastBudgetError = error
            return 'skip-budget'
          }
          this.telemetry.recordSkip('budget_exhausted', safeNow, error)
          this.deferCheckUntil(nextLocalMidnight(safeNow))
          return 'abort-budget'
        }
        lastSlotError = error
        if (!this.isInactive()) {
          recordSlotFailureCooldown(slot)
        }
        return 'proceed'
      } finally {
        if (this.activeSlotGenerating.get(slotKey) === generatingPromise) {
          this.activeSlotGenerating.delete(slotKey)
        }
        settleGenerating?.(generatedOk)
      }
    }

    const slotCandidates = buildDueScheduleCandidates({ safeNow, today, tomorrow, settings })
    for (const candidate of slotCandidates) {
      if (!candidate.enabled || !candidate.isDue(overview, settings)) continue
      const outcome = await maybeSilent(candidate.slot, candidate.marker, candidate.kind, candidate.targetDate, candidate.isDue)
      if (outcome === 'abort-config') return
      if (outcome === 'abort-budget') { abortedByBudget = true; this.deferCheckUntil(nextLocalMidnight(safeNow)); break }
    }
    const postSettings = this.store.lifeSettings()
    const postAuto = normalizeAutoScheduleSettings(postSettings)
    const postFocus = this.resolveArbiter()?.getFocusLevel(safeNow)
    if (!this.isInactive() && postAuto.autoScheduleEnabled && !this.store.silent() && this.store.currentVibePreset() !== 'focus-silent'
      && postFocus !== 'L0_CODING_FLOW' && postFocus !== 'DND_OR_CALL' && !isDesktopDndActive(this.ctx)
      && !isVoiceCallActive(this.ctx, postAuto.autoScheduleSessionId ?? undefined)
      && !isVoiceCallActive(this.ctx) && hour >= postSettings.diaryHour) {
      const memoryConsolidate = readMemoryConsolidateService(this.ctx)
      let pendingPetIds: readonly unknown[] = []
      if (memoryConsolidate !== undefined && typeof memoryConsolidate.listPendingPetSessionIds === 'function') {
        try {
          const rawPetIds: unknown = memoryConsolidate.listPendingPetSessionIds()
          if (Array.isArray(rawPetIds)) pendingPetIds = rawPetIds
        } catch (error) { this.ctx.logger.debug('companion: listPendingPetSessionIds in check skipped: %s', error) }
      }
      const candidateIds = collectDreamCandidateIds({
        autoScheduleSessionId: postAuto.autoScheduleSessionId,
        liveRootIds: this.liveRoots().map(root => root.session.id),
        fallbackSessionId: this.resolveDreamSessionId(postAuto.autoScheduleSessionId ?? ''),
        pendingPetIds,
      })
      let dreamCompleted = false
      let deferredBusyRoot = false
      for (const dreamSessionId of candidateIds) {
        if (this.isInactive()) break
        if (
          this.lastDreamDayBySession.get(dreamSessionId) === today
          || this.dreamInFlightSessions.has(dreamSessionId)
          || this.dreamTimers.has(dreamSessionId)
        ) continue
        const isPetDream = dreamSessionId.startsWith('avenlo-pet:')
        const root = isPetDream ? undefined : this.findLiveRoot(dreamSessionId)
        const live = this.liveRoots()
        const petBlocked = isPetDream && live.length > 0 && !live.some(candidate => this.isRootIdle(candidate))
        if ((root !== undefined && !this.isRootIdle(root)) || petBlocked) {
          this.pendingDreamSessions.add(dreamSessionId)
          deferredBusyRoot = true
        } else {
          this.pendingDreamSessions.delete(dreamSessionId)
          if (await this.maybeConsolidateDream(dreamSessionId, safeNow)) dreamCompleted = true
        }
      }
      if (!abortedByBudget) {
        if (generatedKeys.size > 0 || dreamCompleted) this.telemetry.recordCompleted(safeNow)
        else if (lastSlotError !== undefined) this.telemetry.recordSkip('model_error', safeNow, lastSlotError)
        else if (lastBudgetError !== undefined) this.telemetry.recordSkip('budget_exhausted', safeNow, lastBudgetError)
        else if (deferredBusyRoot) this.telemetry.recordSkip('no_idle_session', safeNow)
        else if (overview.hasDiaryForDate(today)) this.telemetry.recordSkip('already_ran_today', safeNow)
        else this.telemetry.clearSkipState()
      }
    } else if (!abortedByBudget) {
      if (generatedKeys.size > 0) this.telemetry.recordCompleted(safeNow)
      else if (lastSlotError !== undefined) this.telemetry.recordSkip('model_error', safeNow, lastSlotError)
      else if (lastBudgetError !== undefined) this.telemetry.recordSkip('budget_exhausted', safeNow, lastBudgetError)
      else if (overview.hasDiaryForDate(today)) this.telemetry.recordSkip('already_ran_today', safeNow)
      else this.telemetry.clearSkipState()
    }
  }

  /**
   * 停止调度器，注销全部监听并清理所有由本插件托管的 `avenlo-companion:` 定时任务。
   */
  dispose(): Promise<void> {
    if (this.disposeTask !== undefined) {
      return this.disposeTask
    }
    this.disposed = true
    this.disposeController.abort(new Error('companion: life scheduler disposed'))
    this.suppressedConfigError = undefined
    this.checkCooldownUntil = 0
    this.warnedConfigSignatures.clear()
    this.slotFailureCooldowns.clear()
    this.dreamRetryBySession.clear()
    if (this.unregisterWakeup !== undefined) {
      this.unregisterWakeup()
      this.unregisterWakeup = undefined
    }
    for (const timer of this.dreamTimers.values()) {
      clearTimeout(timer)
    }
    this.dreamTimers.clear()
    this.pendingDreamSessions.clear()
    this.lifetime.removeEventListener('abort', this.onAbort)
    for (const off of this.listeners.splice(0)) off()

    this.disposeTask = (async () => {
      try {
        await awaitWithTimeout(
          Promise.allSettled([
            this.inFlightCheckPromise,
            ...this.coalescedTriggers.values(),
            ...this.activeDreamPromises,
          ]),
          this.disposeTimeoutMs,
        )
      } finally {
        this.inFlightCheck = false
        this.inFlightCheckPromise = undefined
        this.dreamInFlightSessions.clear()
      }
    })()
    return this.disposeTask
  }
}
