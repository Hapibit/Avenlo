/**
 * 跨端自动成长演化协调器与无会话全局成长演化引擎：
 * - 不依赖任何已选中的桌面会话，直接整合 QQ 主人私聊、全局活跃主人记忆与活体桌面根会话执行真实演化；
 * - 监听桌面非无痕根会话 `turn/end`、`'avenlo/memory-updated'` 与 QQ 主人私聊新增消息累计轮数，
 *   达到阈值且满足静默/免打扰/专注/并发锁守卫时在后台非阻塞自动演化并归零计数。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
import { inspectCoreTables, sanitizeCrossSurfaceSnippet } from './cross-surface-sanitize.ts'
import { emitCompanionUpdated } from './events.ts'
import { CompanionGenerationFailure } from './generation.ts'
import { extractJsonObject } from './generation-silent-helpers.ts'
import { DEFAULT_GROWTH_AUTO_EVOLVE_EVERY } from './growth-evolution-config.ts'
import { isDesktopDndActive, isVoiceCallActive } from './life-scheduler-probes.ts'
import {
  extractReasoningModelCapabilities,
  readDefaultModelSelectionService,
  readLlmService,
} from './service-contracts.ts'
import {
  DEFAULT_SILENT_GENERATION_TIMEOUT_MS,
  findIdleRootAgent,
  isPersonalHistoryIsolatedLens,
  pickDefined,
  pickLowReasoningEffort,
  raceAbortSignal,
  readMemorySessionLens,
  resolvePositiveTimeoutMs,
} from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { GrowthEvolutionResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Listen for committed objective memory additions/approvals/preferences from `avenlo-memory`
     * to synchronize cross-surface turn counters (including bridged QQ owner messages).
     * @param detail - Memory update category.
     * @mode emit
     */
    'avenlo/memory-updated'(detail: { readonly kind: 'remember' | 'approve' | 'preference' }): void
  }
}

const AUTO_FAILURE_COOLDOWN_MS = 5 * 60_000

function estimateCrossSurfaceTokens(prompt: string, outputText: string, attempts = 1): number {
  const promptChars = Array.from(prompt).length * Math.max(1, attempts)
  const outputChars = Array.from(outputText).length
  return Math.max(16, Math.ceil((promptChars + outputChars) * 0.75))
}

async function requestCrossSurfaceGrowthJson(
  ctx: Context,
  preferredAgent: Agent | undefined,
  prompt: string,
  signal: AbortSignal,
  timeoutMs: number,
  onDispatchedTokens: (tokens: number) => void,
): Promise<Record<string, unknown>> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = AbortSignal.any([signal, timeoutSignal])
  let totalOutputText = ''
  let dispatchedAttempts = 0
  try {
    if (preferredAgent !== undefined) {
      let ephemeral: Awaited<ReturnType<Agent['tryGenerateEphemeral']>> | undefined
      try {
        ephemeral = await raceAbortSignal(
          preferredAgent.tryGenerateEphemeral({
            prompt,
            includeSystemContext: false,
            maxOutputTokens: 1536,
            preferLowReasoning: true,
            signal: combined,
          }),
          combined,
          'companion: 跨端成长演化超时。',
        )
      } catch (error: unknown) {
        dispatchedAttempts += 1
        if (combined.aborted) throw error
        ctx.logger.debug('companion: ephemeral cross-surface growth fell back to direct llm: %s', error)
        ephemeral = undefined
      }
      if (ephemeral?.kind === 'text') {
        dispatchedAttempts += 1
        totalOutputText += ephemeral.text
        if (ephemeral.text.trim().length > 0) {
          combined.throwIfAborted()
          return extractJsonObject(ephemeral.text)
        }
      }
    }

    const llm = readLlmService(preferredAgent?.ctx) ?? readLlmService(ctx)
    const defaultModel = readDefaultModelSelectionService(preferredAgent?.ctx) ?? readDefaultModelSelectionService(ctx)
    const selection = defaultModel?.currentSelection()
    const provider = preferredAgent?.options.provider?.trim() || selection?.provider?.trim() || ''
    const model = preferredAgent?.options.model?.trim() || selection?.model?.trim() || ''
    if (llm === undefined || llm.available === false || typeof llm.prepareCall !== 'function' || !provider || !model) {
      throw new CompanionGenerationFailure('companion: 当前尚未配置可用的默认模型，无法执行跨端成长演化。', 'NO_DEFAULT_MODEL')
    }

    const tokenBudgets = [2048, 4096] as const
    let rawText = ''
    for (const [attempt, budget] of tokenBudgets.entries()) {
      const prepared = await raceAbortSignal(
        llm.prepareCall({ provider, model, maxTokens: budget }, combined, pickLowReasoningEffort),
        combined,
        'companion: 跨端成长演化超时。',
      )
      dispatchedAttempts += 1
      let deltaText = ''
      let endedText = ''
      let truncated = false
      const streamRequest = {
        ...prepared.config,
        system: '请严格输出一个合法的 JSON 对象，不要包含任何代码块或多余解释。',
        messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: prompt }] }],
        signal: combined,
      }
      const chunkStream = prepared.streamEphemeral !== undefined
        ? prepared.streamEphemeral(streamRequest)
        : prepared.stream(streamRequest)
      let attemptText = ''
      try {
        for await (const chunk of chunkStream) {
          combined.throwIfAborted()
          if (chunk.type === 'text-delta') deltaText += chunk.text
          else if (chunk.type === 'block-end' && chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
            endedText += chunk.block.text
          } else if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
              const failureCode = typeof chunk.reason.failure?.code === 'string' ? chunk.reason.failure.code.trim() : ''
              const failureMessage = typeof chunk.reason.failure?.message === 'string' ? chunk.reason.failure.message.trim() : ''
              throw new CompanionGenerationFailure(
                `companion: 跨端成长演化失败（${failureMessage || failureCode || chunk.reason.kind}）。`,
                failureCode || undefined,
              )
            }
            if (chunk.reason.kind === 'max-tokens') truncated = true
          }
        }
      } finally {
        attemptText = (deltaText.trim().length > 0 ? deltaText : endedText).trim()
        totalOutputText += attemptText
      }
      if (truncated) {
        if (attempt + 1 < tokenBudgets.length) continue
        throw new CompanionGenerationFailure('companion: 跨端成长演化输出被截断，已跳过保存。', 'MAX_TOKENS_TRUNCATED')
      }
      rawText = attemptText
      break
    }
    combined.throwIfAborted()
    return extractJsonObject(rawText)
  } finally {
    if (dispatchedAttempts > 0) {
      onDispatchedTokens(estimateCrossSurfaceTokens(prompt, totalOutputText, dispatchedAttempts))
    }
  }
}

/** 协调跨端对话轮数累计、后台自动成长演化触发与无会话全局手动成长演化。 */
export class CrossSurfaceGrowthCoordinator {
  private readonly listeners: (() => void)[] = []
  private readonly humanTurnSessions = new Set<string>()
  private readonly recentDesktopBuckets = new Map<string, DesktopSessionSnippetBucket>()
  private readonly timeoutMs: number
  private readonly arbiter: AttentionArbiterService | undefined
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
      ctx.on('avenlo/memory-updated', () => {
        if (this.isInactive()) return
        void this.enqueueTurnSync({ desktopDelta: 0 })
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('avenlo/memory-changed', () => {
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
  }): Promise<void> {
    const task = this.turnSyncChain.then(async () => {
      if (this.isInactive()) return
      await this.store.updateGrowthAutoEvolution((current, prepare) => {
        const qq = countNewQqOwnerInboundInTx(prepare, current.lastCountedQqMessageId ?? 0)
        const totalDelta = input.desktopDelta + qq.count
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
    const defaultModel = readDefaultModelSelectionService(preferredAgent?.ctx)
      ?? readDefaultModelSelectionService(this.ctx)
    const selection = defaultModel?.currentSelection()
    const provider = preferredAgent?.options.provider?.trim() || selection?.provider?.trim() || ''
    const modelId = preferredAgent?.options.model?.trim() || selection?.model?.trim() || ''
    const llmSvc = readLlmService(preferredAgent?.ctx) ?? readLlmService(this.ctx)
    if (!provider || !modelId || llmSvc === undefined || typeof llmSvc.resolveModelInfo !== 'function') {
      throw new CompanionGenerationFailure('companion: 无法校验跨端自动成长演化模型推理能力，已拒绝执行。', 'BACKGROUND_PERMIT_DENIED')
    }
    let hasReasoningCapability = false
    let reasoningEfforts: readonly string[] = []
    try {
      const info = await Promise.resolve(llmSvc.resolveModelInfo(provider, modelId, signal))
      if (typeof info !== 'object' || info === null) {
        throw new CompanionGenerationFailure('companion: 跨端自动成长演化模型元数据缺失，已拒绝执行。', 'BACKGROUND_PERMIT_DENIED')
      }
      const caps = extractReasoningModelCapabilities(info)
      hasReasoningCapability = caps.hasReasoningCapability
      reasoningEfforts = caps.reasoningEfforts
    } catch (infoError: unknown) {
      if (signal.aborted || infoError instanceof CompanionGenerationFailure) throw infoError
      throw new CompanionGenerationFailure('companion: 跨端自动成长演化模型元数据解析失败，已拒绝执行。', 'BACKGROUND_PERMIT_DENIED')
    }
    const lens = preferredAgent !== undefined ? readMemorySessionLens(this.ctx, preferredAgent.session.id) : 'full'
    const permit = arbiter.acquireBackgroundLlmPermit({
      kind: 'companion-growth',
      allowReasoningModels: false,
      modelId,
      hasReasoningCapability,
      reasoningEfforts,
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
    let dispatchedTokens = 0
    let parsed: Record<string, unknown>
    try {
      parsed = await requestCrossSurfaceGrowthJson(
        this.ctx,
        preferredAgent,
        prompt,
        signal,
        this.timeoutMs,
        (tokens) => { dispatchedTokens = tokens },
      )
    } finally {
      if (autoReservationId !== undefined) {
        const arbiter = this.arbiter ?? this.ctx.get('avenloAttentionArbiter')
        if (dispatchedTokens > 0) {
          arbiter?.recordBackgroundLlmUsage(dispatchedTokens, Date.now(), autoReservationId)
        } else {
          arbiter?.releaseBackgroundLlmPermit?.(autoReservationId, Date.now())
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
      'companion: cross-surface growth evolution completed trigger=%s surface=%s qq=%d mem=%d desktop=%d added=%d',
      trigger,
      material.surfaceDesc,
      material.qqMessages.length,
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
