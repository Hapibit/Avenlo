/**
 * 跨端自动成长演化协调器与无会话全局成长演化引擎：
 * - 不依赖任何已选中的桌面会话，直接整合 QQ 主人私聊、全局活跃主人记忆与活体桌面根会话执行真实演化；
 * - 监听桌面非无痕根会话 `turn/end`、`'avenlo/memory-updated'` 与 QQ 主人私聊新增消息累计轮数，
 *   达到阈值且满足静默/免打扰/专注/并发锁守卫时在后台非阻塞自动演化并归零计数。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AuxiliaryModel, { type AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import type { AttentionArbiterService } from './attention-arbiter.ts'
import {
  buildCrossSurfaceGrowthPrompt,
  collectCrossSurfaceGrowthMaterial,
  countNewQqOwnerInboundInTx,
  extractSessionBlockText,
  isAuxiliaryContextUserSource,
  isGenuineDesktopHumanUserSource,
  MAX_CROSS_SURFACE_ITEM_CHARS,
  parseCrossSurfaceProposals,
  type DesktopSessionSnippetBucket,
} from './cross-surface-growth-material.ts'
import { loadCoreTombstoneMatcher } from './core-tombstone-matcher.ts'
import { hasVerifiedQqOwner, inspectCoreTables, sanitizeCrossSurfaceSnippet } from './cross-surface-sanitize.ts'
import { emitCompanionUpdated } from './events.ts'
import { CompanionGenerationFailure } from './generation.ts'
import {
  createSilentDispatchStats,
  extractJsonObject,
  recordSilentDispatchUsage,
  runAuxiliaryTextCall,
  settleSilentTokenUsage,
  type SilentDispatchStats,
} from './generation-silent-helpers.ts'
import { DEFAULT_GROWTH_AUTO_EVOLVE_EVERY } from './growth-evolution-config.ts'
import { isDesktopDndActive, isVoiceCallActive, probeAuxiliaryModelCapabilities } from './life-scheduler-probes.ts'
import {
  DEFAULT_SILENT_GENERATION_TIMEOUT_MS,
  findIdleRootAgent,
  isPersonalHistoryIsolatedLens,
  isRecord,
  pickDefined,
  raceAbortSignal,
  readMemorySessionLens,
  resolvePositiveTimeoutMs,
} from './shared.ts'
import type { CompanionStore } from './store.ts'
import type {} from './token-usage.ts'
import type { GrowthEvolutionResult } from './types.ts'

import PluginState from '@deepseek-ai/dsh-plugin-state'

const AUTO_FAILURE_COOLDOWN_MS = 5 * 60_000

function estimateCrossSurfaceTokens(prompt: string, outputText: string, attempts = 1): number {
  const promptChars = Array.from(prompt).length * Math.max(1, attempts)
  const outputChars = Array.from(outputText).length
  return Math.max(16, Math.ceil((promptChars + outputChars) * 0.75))
}

async function requestCrossSurfaceGrowthJson(
  ctx: Context,
  slot: AuxiliarySlot,
  preferredAgent: Agent | undefined,
  prompt: string,
  signal: AbortSignal,
  timeoutMs: number,
  stats: SilentDispatchStats,
): Promise<Record<string, unknown>> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = AbortSignal.any([signal, timeoutSignal])
  const rawText = await raceAbortSignal(
    runAuxiliaryTextCall({
      ctx,
      preferredAgent,
      slot,
      system: '请严格输出一个合法的 JSON 对象，不要包含任何代码块或多余解释。',
      prompt,
      tokenBudgets: [2048, 4096],
      signal: combined,
      errorPrefix: 'companion: 跨端成长演化失败',
      noModelMessage: 'companion: 当前尚未配置可用的默认模型，无法执行跨端成长演化。',
      truncatedMessage: 'companion: 跨端成长演化输出被截断，已跳过保存。',
      onResolvedRoute: (route) => { stats.resolvedRoute = route },
      onAttempt: () => { stats.attempts += 1 },
      onOutputText: (text) => { stats.outputChars += Array.from(text).length },
      onUsage: (usage) => { recordSilentDispatchUsage(stats, usage) },
    }),
    combined,
    'companion: 跨端成长演化超时。',
  )
  combined.throwIfAborted()
  return extractJsonObject(rawText)
}

/** 协调跨端对话轮数累计、后台自动成长演化触发与无会话全局手动成长演化。 */
export class CrossSurfaceGrowthCoordinator {
  private readonly listeners: (() => void)[] = []
  private readonly humanTurnSessions = new Set<string>()
  private readonly recentDesktopBuckets = new Map<string, DesktopSessionSnippetBucket>()
  private readonly timeoutMs: number
  private readonly arbiter: AttentionArbiterService | undefined
  private readonly growthSlot: AuxiliarySlot
  private turnSyncChain: Promise<void> = Promise.resolve()
  private inFlight: Promise<GrowthEvolutionResult> | undefined
  private autoFailureCooldownUntil = 0
  private disposed = false
  private readonly onAbort = (): void => { this.dispose() }

  constructor(
    private readonly ctx: Context,
    private readonly store: CompanionStore,
    private readonly lifetime: AbortSignal,
    private readonly publish: () => void,
    options: {
      readonly arbiter?: AttentionArbiterService
      readonly timeoutMs?: number
    } = {},
  ) {
    this.arbiter = options.arbiter
    this.timeoutMs = resolvePositiveTimeoutMs(options.timeoutMs, DEFAULT_SILENT_GENERATION_TIMEOUT_MS)
    this.growthSlot = AuxiliaryModel.bindSlot(ctx, {
      id: 'avenlo-companion-growth',
      defaultModel: 'auxiliary',
      defaultEffort: 'lowest',
      label: {
        en: 'Companion growth evolution',
        zh: '搭子跨端成长演化',
        ja: 'コンパニオン成長進化',
        de: 'Begleiter-Wachstumsentwicklung',
        es: 'Evolución de crecimiento del compañero',
        fr: 'Évolution du compagnon',
        pt: 'Evolução de crescimento do companheiro',
        ru: 'Развитие компаньона',
      },
    }, 'builtin')
    if (lifetime.aborted) {
      this.disposed = true
      return
    }
    this.listeners.push(
      ctx.on('session/event', (session, event) => {
        if (this.isInactive() || session.header.origin === 'subagent') return
        if (event.type === 'turn/start') {
          this.humanTurnSessions.delete(session.id)
          return
        }
        if (event.type === 'user/message') {
          if (isGenuineDesktopHumanUserSource(event.data.source)) {
            this.humanTurnSessions.add(session.id)
            if (!isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) {
              const clean = sanitizeCrossSurfaceSnippet(
                extractSessionBlockText(event.data.content),
                MAX_CROSS_SURFACE_ITEM_CHARS - 6,
                true,
              )
              if (clean !== undefined) this.appendDesktopSnippet(session.id, `主人: ${clean}`, event.time)
            }
          } else if (!isAuxiliaryContextUserSource(event.data.source)) {
            this.humanTurnSessions.delete(session.id)
          }
          return
        }
        if (event.type === 'assistant/message') {
          if (!this.humanTurnSessions.has(session.id)) return
          if (!isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) {
            const clean = sanitizeCrossSurfaceSnippet(
              extractSessionBlockText(event.data.message.content),
              MAX_CROSS_SURFACE_ITEM_CHARS - 4,
              false,
            )
            if (clean !== undefined) this.appendDesktopSnippet(session.id, `我: ${clean}`, event.time)
          }
          return
        }
        if (event.type !== 'turn/end') return
        const hadHumanTurn = this.humanTurnSessions.delete(session.id)
        if (!hadHumanTurn || event.data.reason.kind !== 'completed') return
        if (isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) return
        void this.enqueueTurnSync({ desktopDelta: 1 })
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('session/disposed', (session) => {
        this.humanTurnSessions.delete(session.id)
        this.recentDesktopBuckets.delete(session.id)
      }, { global: true }),
    )
    this.listeners.push(
      PluginState.subscribeAvenloMemoryUpdated(ctx, () => {
        if (this.isInactive()) return
        void this.enqueueTurnSync({ desktopDelta: 0 })
      }, { global: true }),
    )
    this.listeners.push(
      PluginState.subscribeAvenloMemoryChanged(ctx, () => {
        if (this.isInactive()) return
        this.purgeTombstonedDesktopSnippets()
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('avenlo/silent-changed', (silent) => {
        if (this.isInactive() || silent) return
        void this.syncQqTurnsAndMaybeAutoEvolve()
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('avenlo/panic-silent', (silent) => {
        if (this.isInactive() || silent) return
        void this.syncQqTurnsAndMaybeAutoEvolve()
      }, { global: true }),
    )
    this.listeners.push(
      store.coreDb().subscribeDomainChanged((event) => {
        if (this.isInactive() || (event.domain !== 'memory' && event.domain !== 'qq')) return
        if (
          event.domain === 'qq'
          && isRecord(event.detail)
          && event.detail['kind'] === 'qq_owner_memory_curated'
        ) {
          const rawCount = event.detail['count']
          const weight = typeof rawCount === 'number' && Number.isFinite(rawCount)
            ? Math.max(1, Math.min(3, Math.trunc(rawCount)))
            : 1
          void this.recordFeedbackSignal('qq_owner_curated', weight)
          return
        }
        void this.enqueueTurnSync({ desktopDelta: 0 })
      }),
    )
    lifetime.addEventListener('abort', this.onAbort, { once: true })
  }

  private appendDesktopSnippet(sessionId: string, line: string, at: number): void {
    let bucket = this.recentDesktopBuckets.get(sessionId)
    if (bucket === undefined) {
      bucket = { lines: [], lastAt: at }
      this.recentDesktopBuckets.set(sessionId, bucket)
      while (this.recentDesktopBuckets.size > 16) {
        const oldest = this.recentDesktopBuckets.keys().next()
        if (oldest.done) break
        this.recentDesktopBuckets.delete(oldest.value)
      }
    }
    bucket.lines.push(line)
    if (bucket.lines.length > 12) bucket.lines.splice(0, bucket.lines.length - 12)
    bucket.lastAt = at
  }

  private purgeTombstonedDesktopSnippets(): void {
    if (this.recentDesktopBuckets.size === 0 || this.store.coreDb().isClosed()) return
    const matcher = this.store.coreDb().withRead((_db, prepare) => {
      const tables = inspectCoreTables(prepare, ['memory_tombstones'])
      return loadCoreTombstoneMatcher(prepare, tables, (msg, err) => { this.ctx.logger.debug(msg, err) })
    }, undefined)
    if (matcher === undefined) return
    for (const [sessionId, bucket] of this.recentDesktopBuckets) {
      const kept = bucket.lines.filter(line => !matcher.matches(line))
      if (kept.length === 0) this.recentDesktopBuckets.delete(sessionId)
      else if (kept.length !== bucket.lines.length) {
        bucket.lines.splice(0, bucket.lines.length, ...kept)
      }
    }
  }

  private isInactive(): boolean {
    return this.disposed || this.lifetime.aborted
  }

  private enqueueTurnSync(input: {
    readonly desktopDelta: number
    readonly qqCuratedDelta?: number
  }): Promise<void> {
    const task = this.turnSyncChain.then(async () => {
      if (this.isInactive()) return
      await this.store.updateGrowthAutoEvolution((current, prepare) => {
        const qq = countNewQqOwnerInboundInTx(prepare, current.lastCountedQqMessageId ?? 0)
        const qqCuratedDelta = input.qqCuratedDelta !== undefined
          && input.qqCuratedDelta > 0
          && hasVerifiedQqOwner(prepare, inspectCoreTables(prepare, ['im_identities', 'qq_chat_messages']))
          ? input.qqCuratedDelta
          : 0
        const totalDelta = input.desktopDelta + qq.count + qqCuratedDelta
        if (totalDelta === 0 && qq.maxId === undefined) return undefined
        const nextMaxQqId = qq.maxId !== undefined
          ? Math.max(current.lastCountedQqMessageId ?? 0, qq.maxId)
          : current.lastCountedQqMessageId
        return {
          ...current,
          growthTurnsSinceLastEvolve: current.growthTurnsSinceLastEvolve + totalDelta,
          ...pickDefined({ lastCountedQqMessageId: nextMaxQqId }),
        }
      }, this.lifetime)
      if (!this.isInactive()) this.maybeTriggerAutoEvolution()
    })
    this.turnSyncChain = task.catch((error: unknown) => {
      if (!this.isInactive()) {
        this.ctx.logger.debug('companion: cross-surface growth turn sync skipped: %s', error)
      }
    })
    return this.turnSyncChain
  }

  /**
   * 接收来自拥有者复核/编辑成长条目或已验证 QQ 主人记忆精炼的反馈信号，
   * 以有界增量推进跨端自动成长演化节奏（严格遵守每日预算、静默与隐私墙守卫）。
   */
  recordFeedbackSignal(
    kind: 'growth_review' | 'growth_edit' | 'qq_owner_curated',
    weight = 1,
  ): Promise<void> {
    if (this.isInactive() || !this.store.persona().growthEnabled) return Promise.resolve()
    const bounded = Number.isFinite(weight) ? Math.max(1, Math.min(3, Math.trunc(weight))) : 1
    if (kind === 'qq_owner_curated') {
      return this.enqueueTurnSync({ desktopDelta: 0, qqCuratedDelta: bounded })
    }
    return this.enqueueTurnSync({ desktopDelta: bounded })
  }

  /** 供后台调度检查同步尚未入账的 QQ 主人私聊轮数，并在达到阈值时触发非阻塞自动成长演化。 */
  syncQqTurnsAndMaybeAutoEvolve(): Promise<void> {
    if (this.isInactive()) return Promise.resolve()
    return this.enqueueTurnSync({ desktopDelta: 0 })
  }

  private canRunAutoEvolution(nowMs: number): boolean {
    if (this.isInactive() || this.inFlight !== undefined) return false
    if (nowMs < this.autoFailureCooldownUntil) return false
    const persona = this.store.persona()
    if (!persona.growthEnabled || persona.growthAutoEvolveEnabled === false) return false
    const threshold = persona.growthAutoEvolveEvery ?? DEFAULT_GROWTH_AUTO_EVOLVE_EVERY
    if ((persona.growthTurnsSinceLastEvolve ?? 0) < threshold) return false
    if (this.store.silent() || this.store.currentVibePreset() === 'focus-silent') return false
    if (isDesktopDndActive(this.ctx) || isVoiceCallActive(this.ctx)) return false
    const focus = (this.arbiter ?? this.ctx.get('avenloAttentionArbiter'))?.getFocusLevel(nowMs)
    if (focus === 'DND_OR_CALL' || focus === 'L0_CODING_FLOW') return false
    return true
  }

  private recordAutoEvolutionDeferred(error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error)
    const concise = raw.replace(/^companion:\s*/u, '').replaceAll(/\s+/gu, ' ').trim()
    const chars = Array.from(concise)
    const clipped = chars.length <= 120 ? concise : `${chars.slice(0, 120).join('')}…`
    const summary = `自动跨端演化暂缓：${clipped || '未知原因'}`
    void this.store.updateGrowthAutoEvolution(current => ({
      ...current,
      growthLastEvolveSummary: summary,
    }), this.lifetime).then((outcome) => {
      if (outcome.changed && !this.isInactive()) {
        this.publish()
        emitCompanionUpdated(this.ctx, 'growth')
      }
    }, (persistError: unknown) => {
      if (!this.isInactive()) {
        this.ctx.logger.debug('companion: persist auto evolution deferral summary skipped: %s', persistError)
      }
    })
  }

  private maybeTriggerAutoEvolution(): void {
    const nowMs = Date.now()
    if (!this.canRunAutoEvolution(nowMs)) return
    void this.runEvolution(this.lifetime, 'auto').catch((error: unknown) => {
      if (this.isInactive()) return
      this.autoFailureCooldownUntil = Date.now() + AUTO_FAILURE_COOLDOWN_MS
      this.ctx.logger.warn(
        'companion: auto cross-surface growth evolution failed: %s',
        error instanceof Error ? error.message : String(error),
      )
      this.recordAutoEvolutionDeferred(error)
    })
  }

  /**
   * 执行一次不依赖任何选中桌面会话的全局跨端成长演化（合并 QQ 主人私聊、全局活跃主人记忆与活体桌面根会话）。
   * @param signal - 当前拥有者请求取消信号。
   * @returns 实际落盘的新增成长特质与统计结果。
   */
  async evolveGlobal(signal: AbortSignal): Promise<GrowthEvolutionResult> {
    this.lifetime.throwIfAborted()
    signal.throwIfAborted()
    if (this.disposed) throw new Error('companion: 跨端成长演化协调器已关闭。')
    if (!this.store.persona().growthEnabled) throw new Error('companion: growth is disabled by the user')
    const combined = AbortSignal.any([signal, this.lifetime])
    if (this.inFlight !== undefined) {
      return raceAbortSignal(this.inFlight, combined, 'companion: 跨端成长演化已取消。')
    }
    return this.runEvolution(combined, 'manual')
  }

  private runEvolution(signal: AbortSignal, trigger: 'manual' | 'auto'): Promise<GrowthEvolutionResult> {
    const run = this.executeEvolution(signal, trigger).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined
    })
    this.inFlight = run
    return run
  }

  private async acquireAutoBackgroundPermit(
    preferredAgent: Agent | undefined,
    estimatedTokens: number,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const arbiter = this.arbiter ?? this.ctx.get('avenloAttentionArbiter')
    if (arbiter === undefined) {
      throw new CompanionGenerationFailure('companion: 缺少 AttentionArbiter，已拒绝后台自动成长演化。', 'BACKGROUND_PERMIT_DENIED')
    }
    const probed = await probeAuxiliaryModelCapabilities({
      ctx: this.ctx,
      slot: this.growthSlot,
      preferredAgent,
      signal,
    })
    if (!probed.ok) {
      const detail = probed.reason === 'missing-metadata'
        ? 'companion: 跨端自动成长演化模型元数据缺失，已拒绝执行。'
        : probed.reason === 'resolve-failed'
          ? 'companion: 跨端自动成长演化模型元数据解析失败，已拒绝执行。'
          : 'companion: 无法校验跨端自动成长演化模型推理能力，已拒绝执行。'
      throw new CompanionGenerationFailure(detail, 'BACKGROUND_PERMIT_DENIED')
    }
    const lens = preferredAgent !== undefined ? readMemorySessionLens(this.ctx, preferredAgent.session.id) : 'full'
    const permit = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-growth',
      allowReasoningModels: false,
      modelId: probed.modelId,
      hasReasoningCapability: probed.hasReasoningCapability,
      reasoningEfforts: probed.reasoningEfforts,
      lens,
      estimatedTokens,
      nowMs: Date.now(),
    })
    if (!permit.allowed) {
      const code = permit.reason === 'daily_call_budget_exceeded' || permit.reason === 'daily_token_budget_exceeded'
        ? 'DAILY_BUDGET_EXCEEDED'
        : 'BACKGROUND_PERMIT_DENIED'
      throw new CompanionGenerationFailure(
        `companion: 跨端自动成长演化未获 AttentionArbiter 许可（${permit.reason ?? 'denied'}）。`,
        code,
      )
    }
    return permit.reservationId
  }

  private async executeEvolution(signal: AbortSignal, trigger: 'manual' | 'auto'): Promise<GrowthEvolutionResult> {
    signal.throwIfAborted()
    const initialPersona = this.store.persona()
    if (!initialPersona.growthEnabled) {
      if (trigger === 'manual') throw new Error('companion: growth is disabled by the user')
      return { added: 0, traits: [], scope: 'all' }
    }
    const consumedTurns = Math.max(0, Math.trunc(initialPersona.growthTurnsSinceLastEvolve ?? 0))
    const nowMs = Date.now()
    const material = await collectCrossSurfaceGrowthMaterial(
      this.ctx,
      this.store,
      this.recentDesktopBuckets,
      signal,
      nowMs,
    )
    const hasAnyMaterial = material.qqMessages.length > 0
      || material.voiceCues.length > 0
      || material.diaryDigests.length > 0
      || material.memories.length > 0
      || material.desktopSnippets.length > 0

    if (!hasAnyMaterial) {
      const emptySummary = '暂无可用的跨端对话或主人记忆素材，本次未新增成长特征。'
      await this.store.updateGrowthAutoEvolution(current => ({
        ...current,
        growthTurnsSinceLastEvolve: Math.max(0, current.growthTurnsSinceLastEvolve - consumedTurns),
        growthLastEvolvedAt: nowMs,
        growthLastEvolveSummary: emptySummary,
      }), signal)
      this.publish()
      emitCompanionUpdated(this.ctx, 'growth')
      return { added: 0, traits: [], scope: 'all' }
    }

    const preferredAgent = findIdleRootAgent(this.ctx)
    const prompt = buildCrossSurfaceGrowthPrompt(this.store, material)
    let autoReservationId: string | undefined
    if (trigger === 'auto') {
      const estimatedPermitTokens = Math.max(1536, estimateCrossSurfaceTokens(prompt, '', 1))
      autoReservationId = await this.acquireAutoBackgroundPermit(preferredAgent, estimatedPermitTokens, signal)
    }
    const dispatchStats = createSilentDispatchStats()
    let parsed: Record<string, unknown>
    try {
      parsed = await requestCrossSurfaceGrowthJson(
        this.ctx,
        this.growthSlot,
        preferredAgent,
        prompt,
        signal,
        this.timeoutMs,
        dispatchStats,
      )
    } finally {
      const settleNow = Date.now()
      const settled = dispatchStats.attempts > 0
        ? settleSilentTokenUsage({ kind: 'growth', activePrompt: prompt, stats: dispatchStats, nowMs: settleNow })
        : { arbiterBilledTokens: 0, event: null }
      if (autoReservationId !== undefined) {
        const arbiter = this.arbiter ?? this.ctx.get('avenloAttentionArbiter')
        if (settled.arbiterBilledTokens > 0) {
          arbiter?.recordBackgroundLlmUsage(settled.arbiterBilledTokens, settleNow, autoReservationId)
        } else {
          arbiter?.releaseBackgroundLlmPermit?.(autoReservationId, settleNow)
        }
      }
      if (settled.event !== null) {
        try {
          this.ctx.emit('avenlo/token-usage-recorded', settled.event)
        } catch (emitError: unknown) {
          this.ctx.logger.debug('companion: emit token-usage-recorded skipped: %s', emitError)
        }
      }
    }
    signal.throwIfAborted()
    const { proposals, modelSummary, filteredCount, filteredReasons } = parseCrossSurfaceProposals(parsed, material)
    if (filteredCount > 0) {
      this.ctx.logger.debug(
        'companion: cross-surface growth filtered %d candidate(s): %s',
        filteredCount,
        [...new Set(filteredReasons)].join('; '),
      )
    }

    const addedTraits: string[] = []
    let notRetained = filteredCount
    for (const proposal of proposals) {
      signal.throwIfAborted()
      const commit = await this.store.addGrowth({
        text: proposal.text,
        source: material.sourceLabel,
        weight: proposal.weight,
        layer: proposal.layer,
        stream: proposal.stream,
        ...pickDefined({ evidenceMemoryIds: proposal.evidenceMemoryIds }),
      }, signal, true)
      if (commit.retained) addedTraits.push(proposal.text)
      else notRetained += 1
    }

    const completedAt = Date.now()
    const prefix = trigger === 'auto' ? '自动跨端演化' : '跨端演化'
    const fallbackSummary = addedTraits.length > 0
      ? `${prefix}新增 ${addedTraits.length} 条成长特征（来源：${material.surfaceDesc}）`
      : notRetained > 0
        ? `${prefix}复盘完成（${material.surfaceDesc}），${notRetained} 条候选被保留策略过滤`
        : `${prefix}复盘完成（${material.surfaceDesc}），暂无需新增成长特征`
    const summary = addedTraits.length === 0 && notRetained > 0
      ? (modelSummary !== undefined
        ? `${prefix}（${material.surfaceDesc}），${notRetained} 条候选被保留策略过滤（${modelSummary}）`
        : fallbackSummary)
      : modelSummary !== undefined && addedTraits.length === 0
        ? `${prefix}（${material.surfaceDesc}）：${modelSummary}`
        : addedTraits.length > 0 && modelSummary !== undefined
          ? `${prefix}新增 ${addedTraits.length} 条（${material.surfaceDesc}）：${modelSummary}`
          : fallbackSummary

    await this.store.updateGrowthAutoEvolution(current => ({
      ...current,
      growthTurnsSinceLastEvolve: Math.max(0, current.growthTurnsSinceLastEvolve - consumedTurns),
      growthLastEvolvedAt: completedAt,
      growthLastEvolveSummary: summary,
      ...pickDefined({
        lastCountedQqMessageId: material.latestQqMessageId !== undefined
          ? Math.max(current.lastCountedQqMessageId ?? 0, material.latestQqMessageId)
          : current.lastCountedQqMessageId,
      }),
    }), signal)
    this.autoFailureCooldownUntil = 0
    this.publish()
    emitCompanionUpdated(this.ctx, 'growth')
    this.ctx.logger.info(
      'companion: cross-surface growth evolution completed trigger=%s surface=%s qq=%d diary=%d mem=%d desktop=%d added=%d',
      trigger,
      material.surfaceDesc,
      material.qqMessages.length,
      material.diaryDigests.length,
      material.memories.length,
      material.desktopSnippets.length,
      addedTraits.length,
    )
    return {
      added: addedTraits.length,
      traits: addedTraits,
      scope: 'all',
      ...pickDefined({ notRetained: notRetained > 0 ? notRetained : undefined }),
    }
  }

  /** 释放事件监听，不中断已提交状态。 */
  dispose(): void {
    this.disposed = true
    this.humanTurnSessions.clear()
    this.recentDesktopBuckets.clear()
    for (const off of this.listeners.splice(0)) off()
    this.lifetime.removeEventListener('abort', this.onAbort)
  }
}
