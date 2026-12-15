/** 搭子模拟生活的全静默后台自主调度器；不向任何会话投递定时提醒，并在触发时执行免打扰/静默/通话全量守卫。 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CompanionGenerationFailure, isAgentModelAvailable } from './generation.ts'
import type { CompanionGenerationBridge } from './generation.ts'
import type { LifeSchedulerSnapshot } from './life-store.ts'
import { builtinLifeSource, normalizeAutoScheduleSettings, periodKey } from './life.ts'
import type { LifeSettings } from './life.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionGenerationKind } from './types.ts'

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

/** 托管定时任务统一使用的标题与标识前缀，用于精准识别与卸载清理。 */
export const COMPANION_SCHEDULE_PREFIX = 'avenlo-companion:'

/** 睡前记忆巩固属于临时阻塞或可重试失败的跳过原因；仅 `'already-dreamed-today'` 等终态不重置当日门闩。 */
const RETRYABLE_DREAM_SKIP_REASONS = new Set<string>([
  'missing-session-id',
  'missing-root-session',
  'no-unconsolidated-cues',
  'agent-busy',
  'model-unavailable',
  'llm-failed',
  'parse-failed',
  'in-flight',
  'voice-active',
  'silent',
  'candidates-rejected',
])

/** 支持受控自主调度的生活槽位标识。 */
export type CompanionScheduleSlot = 'diary' | 'dayplan' | 'review-weekly' | 'review-monthly' | 'schedule'

/** 自主调度触发被守卫静默跳过的原因分类。 */
export type CompanionScheduleSkipReason =
  | 'disposed'
  | 'disabled'
  | 'silent'
  | 'dnd'
  | 'voice-active'
  | 'missing-session'
  | 'model-unavailable'
  | 'enqueue-failed'

/** 单次自主调度触发的执行结果。 */
export interface CompanionScheduleTriggerResult {
  readonly executed: boolean
  readonly slot: CompanionScheduleSlot
  readonly requestId?: string
  readonly reason?: CompanionScheduleSkipReason
}

interface ManagedScheduleRecord {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly sessionId?: string
  readonly status?: 'active' | 'inactive'
}

interface ScheduleServiceAccess {
  list(request: { sessionId: SessionId }): Promise<readonly ManagedScheduleRecord[]>
  delete(request: { sessionId: SessionId; id: string }, signal?: AbortSignal): Promise<unknown>
  catalog?(): Promise<readonly ManagedScheduleRecord[]>
}

interface OptionalServiceReader {
  get(name: string, strict?: boolean): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getOptionalService(ctx: Context, key: string): unknown {
  const reader: OptionalServiceReader = ctx
  return reader.get(key)
}

function isScheduleServiceAccess(value: unknown): value is ScheduleServiceAccess {
  return isRecord(value)
    && typeof value['list'] === 'function'
    && typeof value['delete'] === 'function'
}

function resolveScheduleService(ctx: Context): ScheduleServiceAccess | undefined {
  const candidate = getOptionalService(ctx, 'schedule')
  return isScheduleServiceAccess(candidate) ? candidate : undefined
}

function localDay(now: number): string {
  const date = new Date(now)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function nextLocalDay(now: number): string {
  const d = new Date(now)
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(next.getFullYear()).padStart(4, '0')}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`
}

function slotToGenerationKind(slot: CompanionScheduleSlot): CompanionGenerationKind {
  switch (slot) {
    case 'diary': return 'diary'
    case 'dayplan': return 'dayplan'
    case 'review-weekly': return 'weekly'
    case 'review-monthly': return 'monthly'
    case 'schedule': return 'schedule'
  }
}

function isSlotEnabled(slot: CompanionScheduleSlot, settings: LifeSettings): boolean {
  switch (slot) {
    case 'diary': return settings.diaryEnabled
    case 'dayplan': return settings.dayplanEnabled
    case 'review-weekly':
    case 'review-monthly': return settings.reviewEnabled
    case 'schedule': return settings.scheduleEnabled
  }
}

interface SilentConfigIssue {
  readonly signature: string
  readonly message: string
}

interface SilentModelInspection {
  readonly available: boolean
  readonly modelKey: string
  readonly issue?: SilentConfigIssue
}

function toIsoWeekday(jsWeekday: number): number {
  return jsWeekday === 0 ? 7 : jsWeekday
}

function extractConfigCredentialError(error: unknown): SilentConfigIssue | undefined {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  let firstMessage = ''
  while (queue.length > 0 && seen.size < 6) {
    const current = queue.shift()
    if (current === undefined || current === null || seen.has(current)) continue
    seen.add(current)
    let code = ''
    let msg = ''
    if (current instanceof Error) {
      msg = current.message.trim()
      const maybeCode: unknown = Reflect.get(current, 'code')
      if (typeof maybeCode === 'string') code = maybeCode.trim()
      if (current.cause !== undefined) queue.push(current.cause)
    } else if (isRecord(current)) {
      if (typeof current['code'] === 'string') code = current['code'].trim()
      if (typeof current['message'] === 'string') msg = current['message'].trim()
      if (current['cause'] !== undefined) queue.push(current['cause'])
    } else if (typeof current === 'string') {
      msg = current.trim()
    }
    if (!firstMessage && msg) firstMessage = msg
    if (code === 'MISSING_CREDENTIAL' || code === 'NO_ADAPTER' || code === 'INVALID_CREDENTIAL') {
      return {
        signature: `${code}:${msg || firstMessage}`,
        message: msg || firstMessage || code,
      }
    }
    const lower = msg.toLowerCase()
    if (
      lower.includes('missing_credential')
      || lower.includes('no_adapter')
      || lower.includes('invalid_credential')
      || lower.includes('api key')
      || lower.includes('api_key')
      || lower.includes('missing credential')
      || lower.includes('no adapter')
      || msg.includes('尚未配置可用的默认模型')
    ) {
      return {
        signature: `CONFIG:${msg}`,
        message: msg,
      }
    }
  }
  return undefined
}

function readSilentModelKey(ctx: Context, preferredAgent?: Agent): string {
  const llm = getOptionalService(ctx, 'llm')
  const availableFlag = isRecord(llm) ? String(llm['available'] !== false) : 'no-llm'
  if (preferredAgent !== undefined) {
    const opts: unknown = preferredAgent.options
    if (isRecord(opts)) {
      const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
      const m = typeof opts['model'] === 'string' ? opts['model'].trim() : ''
      if (p && m) return `agent:${p}:${m}:${availableFlag}`
    }
  }
  const defaultModel = getOptionalService(ctx, 'agentDefaultModel')
  if (isRecord(defaultModel) && typeof defaultModel['currentSelection'] === 'function') {
    try {
      const sel: unknown = Reflect.apply(defaultModel['currentSelection'], defaultModel, [])
      if (isRecord(sel)) {
        const p = typeof sel['provider'] === 'string' ? sel['provider'].trim() : ''
        const m = typeof sel['model'] === 'string' ? sel['model'].trim() : ''
        return `default:${p}:${m}:${availableFlag}`
      }
    } catch {
      return `default:err:${availableFlag}`
    }
  }
  return `default:none:${availableFlag}`
}

async function inspectSilentModelAvailability(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<SilentModelInspection> {
  const modelKey = readSilentModelKey(ctx, preferredAgent)
  if (preferredAgent !== undefined && await isAgentModelAvailable(ctx, preferredAgent, signal)) {
    return { available: true, modelKey }
  }
  const llm = getOptionalService(ctx, 'llm')
  if (!isRecord(llm) || llm['available'] === false || typeof llm['prepareCall'] !== 'function') {
    return { available: false, modelKey }
  }
  const defaultModel = getOptionalService(ctx, 'agentDefaultModel')
  if (!isRecord(defaultModel) || typeof defaultModel['currentSelection'] !== 'function') {
    if (preferredAgent !== undefined) {
      const opts: unknown = preferredAgent.options
      if (isRecord(opts)) {
        const p = typeof opts['provider'] === 'string' ? opts['provider'].trim() : ''
        if (p && typeof llm['hasAdapter'] === 'function' && Reflect.apply(llm['hasAdapter'], llm, [p]) === false) {
          return {
            available: false,
            modelKey,
            issue: { signature: `NO_ADAPTER:${p}`, message: `no adapter registered for provider "${p}"` },
          }
        }
      }
    }
    return { available: false, modelKey }
  }
  let selection: unknown
  try {
    selection = Reflect.apply(defaultModel['currentSelection'], defaultModel, [])
  } catch (selectionError: unknown) {
    const issue = extractConfigCredentialError(selectionError)
    return { available: false, modelKey, ...(issue === undefined ? {} : { issue }) }
  }
  if (!isRecord(selection)) {
    return {
      available: false,
      modelKey,
      issue: { signature: 'NO_DEFAULT_MODEL', message: 'companion: 当前尚未配置可用的默认模型，无法后台生成。' },
    }
  }
  const provider = typeof selection['provider'] === 'string' ? selection['provider'].trim() : ''
  const model = typeof selection['model'] === 'string' ? selection['model'].trim() : ''
  if (!provider || !model) {
    return {
      available: false,
      modelKey,
      issue: { signature: 'NO_DEFAULT_MODEL', message: 'companion: 当前尚未配置可用的默认模型，无法后台生成。' },
    }
  }
  if (typeof llm['hasAdapter'] === 'function' && Reflect.apply(llm['hasAdapter'], llm, [provider]) === false) {
    return {
      available: false,
      modelKey,
      issue: { signature: `NO_ADAPTER:${provider}`, message: `no adapter registered for provider "${provider}"` },
    }
  }
  if (typeof llm['providerRetryPolicy'] === 'function') {
    try {
      Reflect.apply(llm['providerRetryPolicy'], llm, [provider])
    } catch (policyError: unknown) {
      const issue = extractConfigCredentialError(policyError)
      return { available: false, modelKey, ...(issue === undefined ? {} : { issue }) }
    }
  }
  if (typeof llm['resolveModelInfo'] === 'function') {
    try {
      await Promise.resolve(Reflect.apply(llm['resolveModelInfo'], llm, [provider, model, signal]))
    } catch (resolveError: unknown) {
      const issue = extractConfigCredentialError(resolveError)
      return { available: false, modelKey, ...(issue === undefined ? {} : { issue }) }
    }
  }
  return { available: true, modelKey }
}

async function isSilentModelAvailable(
  ctx: Context,
  preferredAgent?: Agent,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await inspectSilentModelAvailability(ctx, preferredAgent, signal)).available
}

function isManagedRecord(record: Pick<ManagedScheduleRecord, 'id' | 'title'>): boolean {
  return record.title.startsWith(COMPANION_SCHEDULE_PREFIX) || record.id.startsWith(COMPANION_SCHEDULE_PREFIX)
}

function collectionHasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value instanceof Set || value instanceof Map) return value.size > 0
  return false
}

/**
 * 通过结构化鸭子类型检查 `ctx.get('avenloVoice')` 是否处于活跃语音通话状态。
 * @param ctx - 插件宿主上下文。
 * @param sessionId - 可选目标根会话标识。
 * @returns 检测到任意活跃通话标志时返回 true，未安装或空闲时返回 false。
 */
function isVoiceServiceActive(voice: unknown, sessionId?: string): boolean {
  if (!isRecord(voice)) return false
  for (const flag of ['active', 'inCall', 'calling', 'hasActiveCall'] as const) {
    if (voice[flag] === true) return true
  }
  if (typeof voice['activeCallCount'] === 'number' && voice['activeCallCount'] > 0) return true
  if (typeof voice['activeSessionId'] === 'string' && voice['activeSessionId'].trim().length > 0) return true
  for (const collectionKey of ['activeCalls', 'activeSessions', 'calls'] as const) {
    if (collectionHasEntries(voice[collectionKey])) return true
  }
  for (const methodName of ['hasActiveCall', 'isActive', 'isInCall', 'isCallActive', 'hasActiveCalls'] as const) {
    const fn = voice[methodName]
    if (typeof fn === 'function') {
      try {
        if (Reflect.apply(fn, voice, sessionId === undefined ? [] : [sessionId]) === true) return true
        if (sessionId !== undefined && Reflect.apply(fn, voice, []) === true) return true
      } catch {
        // Ignore incompatible optional voice inspection signatures and continue checking.
      }
    }
  }
  for (const listMethod of ['activeSessions', 'listActiveCalls', 'activeCallCount', 'calls'] as const) {
    const fn = voice[listMethod]
    if (typeof fn === 'function') {
      try {
        const res: unknown = Reflect.apply(fn, voice, [])
        if (typeof res === 'number' && res > 0) return true
        if (collectionHasEntries(res)) return true
      } catch {
        // Ignore incompatible optional voice collection methods.
      }
    }
  }
  for (const statusMethod of ['status', 'getState'] as const) {
    const fn = voice[statusMethod]
    if (typeof fn === 'function') {
      try {
        const result: unknown = Reflect.apply(fn, voice, sessionId === undefined ? [] : [sessionId])
        if (isRecord(result)) {
          if (result['active'] === true || result['inCall'] === true) return true
          const state = result['state']
          if (state === 'active' || state === 'connected' || state === 'connecting' || state === 'speaking') {
            return true
          }
        }
      } catch {
        // Ignore optional status errors.
      }
    }
  }
  return false
}

/**
 * 判断当前（或指定主会话）是否存在活跃语音通话，用于抑制主动搭话与打断冲突。
 * @param ctx - 当前 Cordis 上下文。
 * @param sessionId - 可选目标会话标识，缺省时检查全局通话状态。
 * @returns 当任一语音服务处于通话或播报活跃状态时返回 `true`。
 */
function isVoiceCallActive(ctx: Context, sessionId?: string): boolean {
  return isVoiceServiceActive(getOptionalService(ctx, 'avenloVoicePresence'), sessionId)
    || isVoiceServiceActive(getOptionalService(ctx, 'avenloVoice'), sessionId)
}

/**
 * 检查可选 `avenloDesktopPulse` 是否处于全屏免打扰或会议暂停状态（`paused && (category === 'dnd' || category === 'meeting')`）。
 * @param ctx - 当前 Cordis 上下文。
 * @returns 命中免打扰或会议状态时返回 `true`，未安装、普通未启用或常规活动时返回 `false`。
 */
function isDesktopDndActive(ctx: Context): boolean {
  const pulse = getOptionalService(ctx, 'avenloDesktopPulse')
  if (!isRecord(pulse) || typeof pulse['current'] !== 'function') return false
  try {
    const snap: unknown = Reflect.apply(pulse['current'], pulse, [])
    if (!isRecord(snap) || snap['paused'] !== true) return false
    const category = snap['category']
    const pauseReason = snap['pauseReason']
    return category === 'dnd'
      || category === 'meeting'
      || pauseReason === 'dnd-fullscreen'
      || pauseReason === 'meeting'
  } catch (pulseError) {
    void pulseError
    return false
  }
}

function awaitWithAbortSignal(batch: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return batch
  return new Promise<void>((resolve, reject) => {
    const rejectAborted = (): void => {
      try {
        signal.throwIfAborted()
        reject(new Error('companion: schedule sync aborted'))
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (signal.aborted) {
      rejectAborted()
      return
    }
    const onAbort = (): void => {
      rejectAborted()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    batch.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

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
  private suppressedConfigError: { readonly day: string; readonly modelKey: string; readonly signature: string } | undefined
  private readonly warnedConfigSignatures = new Set<string>()
  private readonly tracked = new Map<string, { sessionId: SessionId; id: string; title: string }>()
  private readonly lastSessionActivityAt = new Map<SessionId, number>()
  private readonly pendingDreamSessions = new Set<string>()
  private readonly silentTriggeredSlots = new Set<string>()
  private readonly coalescedTriggers = new Map<string, Promise<CompanionScheduleTriggerResult>>()
  private readonly activeSlotGenerating = new Map<string, Promise<boolean>>()
  private readonly silentCheckGeneratedKeys = new WeakMap<Promise<void>, Set<string>>()
  private readonly listeners: (() => void)[] = []
  private readonly lastDreamDayBySession = new Map<string, string>()
  private readonly dreamRetryBySession = new Map<
    string,
    { readonly day: string; readonly attempts: number; readonly nextRetryAt: number }
  >()
  private readonly slotFailureCooldowns = new Map<
    CompanionScheduleSlot,
    { readonly day: string; readonly attempts: number; readonly nextRetryAt: number }
  >()
  private lastPrunedDay = ''
  private injectedSubfiber: Fiber | undefined
  private disposed = false
  private readonly dreamTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private silentTimer: ReturnType<typeof setInterval> | undefined
  private readonly onAbort = (): void => {
    void this.dispose()
  }

  /**
   * @param ctx - 插件所属 Cordis 上下文。
   * @param store - 唯一搭子与生活存储实例。
   * @param generation - 角色生成单次授权桥。
   * @param lifetime - 插件卸载取消信号。
   * @param onPublish - 可选的后台静默生成提交后状态发布回调，用于立即刷新订阅与 pluginState。
   */
  constructor(
    private readonly ctx: Context,
    private readonly store: CompanionStore,
    private readonly generation: CompanionGenerationBridge,
    private readonly lifetime: AbortSignal,
    private readonly onPublish?: () => void,
  ) {
    if (lifetime.aborted) {
      this.disposed = true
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
      ctx.on('agent/created', () => {
        this.suppressedConfigError = undefined
        void this.sync().catch(() => {})
      }, { global: true }),
    )
    this.listeners.push(
      ctx.on('agent/disposed', () => {
        void this.sync().catch(() => {})
      }, { global: true }),
    )
    this.listeners.push(
      generation.onScheduledCommit((info) => {
        if (!this.isInactive()) {
          this.ctx.emit('avenlo/companion-life-generated', info)
          if (info.kind === 'diary') {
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
            const memoryConsolidate = getOptionalService(this.ctx, 'avenloMemoryConsolidate')
            if (isRecord(memoryConsolidate) && typeof memoryConsolidate['listPendingPetSessionIds'] === 'function') {
              try {
                const rawPetIds: unknown = Reflect.apply(memoryConsolidate['listPendingPetSessionIds'], memoryConsolidate, [])
                if (Array.isArray(rawPetIds)) {
                  const hasIdleRoot = this.liveRoots().some(candidate => this.isRootIdle(candidate))
                  for (const petSid of rawPetIds) {
                    if (typeof petSid !== 'string' || petSid.trim().length === 0) continue
                    if (hasIdleRoot) this.scheduleDreamAfterSettle(petSid)
                    else this.pendingDreamSessions.add(petSid)
                  }
                }
              } catch {
                // 忽略可选桌宠队列枚举异常，不阻断主会话睡前巩固。
              }
            }
          }
        }
      }),
    )
    this.injectedSubfiber = ctx.inject(['schedule'], (subCtx: Context) => {
      void this.sync().catch(() => {})
      subCtx.effect(() => () => {
        this.tracked.clear()
      })
    })
    const pollSilent = setInterval(() => {
      void this.runSilentBackgroundCheck().catch(() => {})
    }, 5 * 60_000)
    pollSilent.unref()
    this.silentTimer = pollSilent
    lifetime.addEventListener('abort', this.onAbort, { once: true })
  }

  private isInactive(): boolean {
    return this.disposed || this.lifetime.aborted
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
    const roots = this.liveRoots()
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

  private async collectManagedRecords(
    schedule: ScheduleServiceAccess,
    candidateSessionId: string | null,
  ): Promise<{ sessionId: SessionId; record: ManagedScheduleRecord }[]> {
    const collected = new Map<string, { sessionId: SessionId; record: ManagedScheduleRecord }>()
    if (typeof schedule.catalog === 'function') {
      const entries = await schedule.catalog()
      for (const entry of entries) {
        if (isManagedRecord(entry) && typeof entry.sessionId === 'string' && entry.sessionId.length > 0) {
          collected.set(`${entry.sessionId}:${entry.id}`, {
            sessionId: entry.sessionId as SessionId,
            record: entry,
          })
        }
      }
      return [...collected.values()]
    }
    const sessions = new Set<SessionId>()
    for (const item of this.tracked.values()) sessions.add(item.sessionId)
    if (candidateSessionId !== null) sessions.add(candidateSessionId as SessionId)
    for (const root of this.ctx.get('agents')?.roots() ?? []) sessions.add(root.session.id)
    for (const sessionId of sessions) {
      const list = await schedule.list({ sessionId })
      for (const record of list) {
        if (isManagedRecord(record)) {
          collected.set(`${sessionId}:${record.id}`, { sessionId, record })
        }
      }
    }
    return [...collected.values()]
  }

  private async removeAllManaged(schedule: ScheduleServiceAccess, candidateSessionId: string | null): Promise<void> {
    const existing = await this.collectManagedRecords(schedule, candidateSessionId)
    for (const { sessionId, record } of existing) {
      try {
        await schedule.delete({ sessionId, id: record.id })
      } catch {
        // Ignore transient deletion errors when the target service or row already closed.
      }
    }
    this.tracked.clear()
  }

  /**
   * 清理可选 `ScheduleService` 中历史残留的 `avenlo-companion:` 定时任务，绝不再创建任何可见定时任务；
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
      nextBatch.promise.catch(() => {})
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
      if (bound !== undefined) return bound
    }
    return this.selectAutoRoot({ requireIdle: true }) ?? this.selectAutoRoot({ requireIdle: false })
  }

  private resolveDreamSessionId(sessionId: string): string {
    const trimmed = sessionId.trim()
    if (trimmed.length > 0) return trimmed
    const { autoScheduleSessionId } = normalizeAutoScheduleSettings(this.store.lifeSettings())
    return this.resolvePreferredAgent(autoScheduleSessionId)?.session.id ?? ''
  }

  private async performSyncPass(): Promise<void> {
    if (this.isInactive()) {
      return
    }
    this.suppressedConfigError = undefined
    this.slotFailureCooldowns.clear()
    const schedule = resolveScheduleService(this.ctx)
    if (schedule === undefined) {
      this.tracked.clear()
      return
    }
    await this.removeAllManaged(schedule, null)
  }

  private notifyPublished(): void {
    if (this.isInactive()) return
    try {
      this.onPublish?.()
    } catch {
      // 忽略后台写入触发界面刷新时的发布异常，避免影响主调度流程。
    }
  }

  private warnConfigIssueOnce(issue: SilentConfigIssue): void {
    if (this.warnedConfigSignatures.has(issue.signature)) return
    this.warnedConfigSignatures.add(issue.signature)
    console.warn(`companion: 后台生活自动生成已暂停（${issue.signature}）：${issue.message}`)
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
      if (this.isInactive()) {
        return { executed: false, slot, reason: 'disposed' }
      }
      const today = localDay(safeNow)
      const settings = this.store.lifeSettings()
      const { autoScheduleEnabled, autoScheduleSessionId } = normalizeAutoScheduleSettings(settings)
      if (!autoScheduleEnabled || !isSlotEnabled(slot, settings)) {
        return { executed: false, slot, reason: 'disabled' }
      }
      if (this.store.silent()) {
        return { executed: false, slot, reason: 'silent' }
      }
      if (isDesktopDndActive(this.ctx)) {
        return { executed: false, slot, reason: 'dnd' }
      }
      const initialPreferredAgent = this.resolvePreferredAgent(autoScheduleSessionId)
      if (
        isVoiceCallActive(this.ctx, autoScheduleSessionId ?? undefined)
        || (initialPreferredAgent !== undefined && isVoiceCallActive(this.ctx, initialPreferredAgent.session.id))
        || isVoiceCallActive(this.ctx)
      ) {
        return { executed: false, slot, reason: 'voice-active' }
      }

      const targetDate = slot === 'dayplan' && settings.dayplanHour >= 12 ? nextLocalDay(safeNow) : today
      const slotKey = `${slot}:${targetDate}`
      const existing = this.coalescedTriggers.get(slotKey)
      if (existing !== undefined) {
        return await existing
      }

      const run = (async (): Promise<CompanionScheduleTriggerResult> => {
        while (this.inFlightCheckPromise !== undefined) {
          const inflightCheck = this.inFlightCheckPromise
          await Promise.allSettled([inflightCheck])
          if (this.isInactive()) {
            return { executed: false, slot, reason: 'disposed' }
          }
          if (this.silentCheckGeneratedKeys.get(inflightCheck)?.has(slotKey)) {
            return { executed: true, slot }
          }
        }
        if (this.isInactive()) {
          return { executed: false, slot, reason: 'disposed' }
        }
        const activeGen = this.activeSlotGenerating.get(slotKey)
        if (activeGen !== undefined) {
          const succeeded = await activeGen.catch(() => false)
          if (this.isInactive()) {
            return { executed: false, slot, reason: 'disposed' }
          }
          if (succeeded) {
            return { executed: true, slot }
          }
        }

        let settleGenerating: ((succeeded: boolean) => void) | undefined
        const generatingPromise = new Promise<boolean>((resolve) => {
          settleGenerating = resolve
        })
        generatingPromise.catch(() => {})
        this.activeSlotGenerating.set(slotKey, generatingPromise)
        let generatedOk = false
        try {
          const currentSettings = this.store.lifeSettings()
          const currentAuto = normalizeAutoScheduleSettings(currentSettings)
          if (!currentAuto.autoScheduleEnabled || !isSlotEnabled(slot, currentSettings)) {
            return { executed: false, slot, reason: 'disabled' }
          }
          if (this.store.silent()) {
            return { executed: false, slot, reason: 'silent' }
          }
          if (isDesktopDndActive(this.ctx)) {
            return { executed: false, slot, reason: 'dnd' }
          }
          const preferredAgent = this.resolvePreferredAgent(currentAuto.autoScheduleSessionId)
          if (
            isVoiceCallActive(this.ctx, currentAuto.autoScheduleSessionId ?? undefined)
            || (preferredAgent !== undefined && isVoiceCallActive(this.ctx, preferredAgent.session.id))
            || isVoiceCallActive(this.ctx)
          ) {
            return { executed: false, slot, reason: 'voice-active' }
          }
          const modelReady = await isSilentModelAvailable(this.ctx, preferredAgent, this.lifetime)
          if (this.isInactive()) {
            return { executed: false, slot, reason: 'disposed' }
          }
          if (!modelReady) {
            return { executed: false, slot, reason: 'model-unavailable' }
          }
          if (this.store.silent()) {
            return { executed: false, slot, reason: 'silent' }
          }
          const recheckSettings = this.store.lifeSettings()
          const recheckAuto = normalizeAutoScheduleSettings(recheckSettings)
          if (!recheckAuto.autoScheduleEnabled || !isSlotEnabled(slot, recheckSettings)) {
            return { executed: false, slot, reason: 'disabled' }
          }
          if (isDesktopDndActive(this.ctx)) {
            return { executed: false, slot, reason: 'dnd' }
          }
          const latestAgent = this.resolvePreferredAgent(recheckAuto.autoScheduleSessionId)
          if (
            isVoiceCallActive(this.ctx, recheckAuto.autoScheduleSessionId ?? undefined)
            || (latestAgent !== undefined && isVoiceCallActive(this.ctx, latestAgent.session.id))
            || isVoiceCallActive(this.ctx)
          ) {
            return { executed: false, slot, reason: 'voice-active' }
          }
          const kind = slotToGenerationKind(slot)
          const resolvedDate = slot === 'dayplan' && recheckSettings.dayplanHour >= 12 ? nextLocalDay(safeNow) : today
          await this.generation.generateSilently(kind, resolvedDate, this.lifetime, {
            ...(latestAgent === undefined ? {} : { preferredAgent: latestAgent }),
            scheduled: true,
          })
          generatedOk = true
          this.slotFailureCooldowns.delete(slot)
          this.notifyPublished()
          return { executed: true, slot }
        } finally {
          if (this.activeSlotGenerating.get(slotKey) === generatingPromise) {
            this.activeSlotGenerating.delete(slotKey)
          }
          settleGenerating?.(generatedOk)
        }
      })().catch((): CompanionScheduleTriggerResult => ({ executed: false, slot, reason: 'enqueue-failed' }))
        .finally(() => {
          if (this.coalescedTriggers.get(slotKey) === run) {
            this.coalescedTriggers.delete(slotKey)
          }
        })

      this.coalescedTriggers.set(slotKey, run)
      return await run
    } catch {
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

  private async maybeConsolidateDream(sessionId: string, now = Date.now()): Promise<void> {
    const today = localDay(now)
    this.pruneDailyState(today, now)
    const targetSessionId = this.resolveDreamSessionId(sessionId)
    const retryState = targetSessionId.length > 0 ? this.dreamRetryBySession.get(targetSessionId) : undefined
    if (
      targetSessionId.length === 0
      || this.lastDreamDayBySession.get(targetSessionId) === today
      || (retryState !== undefined && retryState.day === today && (retryState.attempts >= 4 || now < retryState.nextRetryAt))
      || this.isInactive()
      || this.store.silent()
      || this.store.currentVibePreset() === 'focus-silent'
      || isDesktopDndActive(this.ctx)
      || isVoiceCallActive(this.ctx)
      || isVoiceCallActive(this.ctx, targetSessionId)
    ) {
      return
    }
    const memoryConsolidate = getOptionalService(this.ctx, 'avenloMemoryConsolidate')
    if (!isRecord(memoryConsolidate) || typeof memoryConsolidate['consolidateDream'] !== 'function') {
      return
    }
    if (typeof memoryConsolidate['hasUnconsolidatedCues'] === 'function') {
      try {
        const hasCues: unknown = Reflect.apply(memoryConsolidate['hasUnconsolidatedCues'], memoryConsolidate, [targetSessionId])
        if (hasCues === false) {
          let needsHygiene = false
          if (typeof memoryConsolidate['needsHygieneConsolidation'] === 'function') {
            try {
              needsHygiene = Reflect.apply(memoryConsolidate['needsHygieneConsolidation'], memoryConsolidate, [targetSessionId]) === true
            } catch (hygieneProbeError) {
              void hygieneProbeError
            }
          }
          if (!needsHygiene) return
        }
      } catch (probeError) {
        // 可选预检接口签名不兼容时交由 consolidateDream 自身守卫处理。
        void probeError
      }
    }
    this.lastDreamDayBySession.set(targetSessionId, today)
    const recordDreamRetry = (): void => {
      if (this.lastDreamDayBySession.get(targetSessionId) === today) {
        this.lastDreamDayBySession.delete(targetSessionId)
      }
      const prev = this.dreamRetryBySession.get(targetSessionId)
      const attempts = prev !== undefined && prev.day === today ? prev.attempts + 1 : 1
      const backoffMs = attempts <= 2 ? 5 * 60_000 : attempts === 3 ? 15 * 60_000 : 30 * 60_000
      this.dreamRetryBySession.set(targetSessionId, { day: today, attempts, nextRetryAt: now + backoffMs })
    }
    try {
      const outcome: unknown = await Promise.resolve(
        Reflect.apply(memoryConsolidate['consolidateDream'], memoryConsolidate, [targetSessionId, today, this.lifetime]),
      )
      const skippedReason = isRecord(outcome) ? outcome['skippedReason'] : undefined
      if (typeof skippedReason === 'string' && RETRYABLE_DREAM_SKIP_REASONS.has(skippedReason)) {
        recordDreamRetry()
      } else {
        this.dreamRetryBySession.delete(targetSessionId)
      }
    } catch (dreamError) {
      recordDreamRetry()
      this.ctx.logger.warn(
        `companion: dream memory consolidation failed: ${dreamError instanceof Error ? dreamError.message : String(dreamError)}`,
      )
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
      }
      this.inFlightCheck = false
    })
    this.silentCheckGeneratedKeys.set(run, generatedKeys)
    this.inFlightCheckPromise = run
    return run
  }

  private async executeSilentBackgroundCheck(safeNow: number, generatedKeys: Set<string>): Promise<void> {
    if (this.isInactive()) return
    const today = localDay(safeNow)
    const tomorrow = nextLocalDay(safeNow)
    this.pruneDailyState(today, safeNow)
    const overview = this.store.lifeSchedulerSnapshot(today, tomorrow)
    const settings = overview.settings
    const { autoScheduleEnabled, autoScheduleSessionId } = normalizeAutoScheduleSettings(settings)
    if (
      !autoScheduleEnabled
      || this.store.silent()
      || this.store.currentVibePreset() === 'focus-silent'
      || isDesktopDndActive(this.ctx)
      || isVoiceCallActive(this.ctx, autoScheduleSessionId ?? undefined)
      || isVoiceCallActive(this.ctx)
    ) {
      return
    }
    const preferredAgent = this.resolvePreferredAgent(autoScheduleSessionId)
    if (preferredAgent !== undefined && isVoiceCallActive(this.ctx, preferredAgent.session.id)) {
      return
    }
    const initialModelKey = readSilentModelKey(this.ctx, preferredAgent)
    if (this.suppressedConfigError !== undefined) {
      if (this.suppressedConfigError.day === today && this.suppressedConfigError.modelKey === initialModelKey) {
        return
      }
      this.suppressedConfigError = undefined
    }
    const modelCheck = await inspectSilentModelAvailability(this.ctx, preferredAgent, this.lifetime)
    if (!modelCheck.available) {
      if (modelCheck.issue !== undefined) {
        this.warnConfigIssueOnce(modelCheck.issue)
        this.suppressedConfigError = {
          day: today,
          modelKey: modelCheck.modelKey,
          signature: modelCheck.issue.signature,
        }
      }
      return
    }

    const localDate = new Date(safeNow)
    const hour = localDate.getHours()
    const weekday = localDate.getDay()
    const isoWeekday = toIsoWeekday(weekday)
    const dayOfMonth = localDate.getDate()

    type SlotOutcome = 'proceed' | 'abort-config' | 'abort-budget'
    const recordSlotFailureCooldown = (slot: CompanionScheduleSlot): void => {
      const prev = this.slotFailureCooldowns.get(slot)
      const attempts = prev !== undefined && prev.day === today ? prev.attempts + 1 : 1
      const backoffMs = attempts === 1
        ? 5 * 60_000
        : attempts === 2
          ? 15 * 60_000
          : attempts === 3
            ? 30 * 60_000
            : 60 * 60_000
      this.slotFailureCooldowns.set(slot, { day: today, attempts, nextRetryAt: safeNow + backoffMs })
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
        const succeeded = await inflightTrigger.catch(() => false)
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
        this.isInactive()
        || !latestAuto.autoScheduleEnabled
        || !isSlotEnabled(slot, latestSettings)
        || this.store.silent()
        || isDesktopDndActive(this.ctx)
        || isVoiceCallActive(this.ctx, latestAuto.autoScheduleSessionId ?? undefined)
        || isVoiceCallActive(this.ctx)
        || !isStillDue(latestOverview, latestSettings)
      ) {
        return 'proceed'
      }
      const latestAgent = this.resolvePreferredAgent(latestAuto.autoScheduleSessionId)
      if (latestAgent !== undefined && isVoiceCallActive(this.ctx, latestAgent.session.id)) {
        return 'proceed'
      }
      const latestModelKey = readSilentModelKey(this.ctx, latestAgent)
      if (
        this.suppressedConfigError !== undefined
        && this.suppressedConfigError.day === today
        && this.suppressedConfigError.modelKey === latestModelKey
      ) {
        return 'abort-config'
      }
      this.silentTriggeredSlots.add(marker)
      let settleGenerating: ((succeeded: boolean) => void) | undefined
      const generatingPromise = new Promise<boolean>((resolve) => {
        settleGenerating = resolve
      })
      generatingPromise.catch(() => {})
      this.activeSlotGenerating.set(slotKey, generatingPromise)
      let generatedOk = false
      try {
        await this.generation.generateSilently(kind, targetDate, this.lifetime, {
          ...(latestAgent === undefined ? {} : { preferredAgent: latestAgent }),
          scheduled: true,
        })
        generatedOk = true
        this.slotFailureCooldowns.delete(slot)
        generatedKeys.add(slotKey)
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
          }
          return 'abort-config'
        }
        if (error instanceof CompanionGenerationFailure && error.code === 'DAILY_BUDGET_EXCEEDED') {
          return 'abort-budget'
        }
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

    const isScheduleDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
      const rawHours = Number.isFinite(currentSettings.scheduleEvolveHours) ? currentSettings.scheduleEvolveHours : 24
      const evolveHours = Math.min(168, Math.max(4, Math.trunc(rawHours)))
      const rawWake = Number.isFinite(currentOverview.schedule.wakeHour) ? currentOverview.schedule.wakeHour : 9
      const wakeHour = Math.min(23, Math.max(0, Math.trunc(rawWake)))
      const lastScheduleAt = currentOverview.schedule.source === builtinLifeSource
        ? 0
        : Math.max(currentOverview.schedule.evolvedAt, currentOverview.schedule.updatedAt)
      if (evolveHours < 24) {
        return lastScheduleAt === 0 || safeNow - lastScheduleAt >= evolveHours * 3_600_000
      }
      if (evolveHours === 24) {
        return hour >= wakeHour && (lastScheduleAt === 0 || localDay(lastScheduleAt) !== today)
      }
      return hour >= wakeHour && (lastScheduleAt === 0 || safeNow - lastScheduleAt >= evolveHours * 3_600_000)
    }

    const dayplanDate = settings.dayplanHour >= 12 ? tomorrow : today
    const isDayplanDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
      if (hour < currentSettings.dayplanHour) return false
      const targetDayplanDate = currentSettings.dayplanHour >= 12 ? tomorrow : today
      if (targetDayplanDate !== dayplanDate) return false
      const existingPlan = currentSettings.dayplanHour >= 12 ? currentOverview.tomorrow : currentOverview.today
      return existingPlan === null
        || existingPlan.date !== dayplanDate
        || existingPlan.source === builtinLifeSource
    }
    const isDiaryDue = (_currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => (
      hour >= currentSettings.diaryHour && !_currentOverview.hasDiaryForDate(today)
    )
    const weeklyKey = periodKey('weekly', today)
    const isWeeklyReviewDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
      const targetIsoWeekday = toIsoWeekday(currentSettings.reviewWeeklyDay)
      const windowReached = isoWeekday > targetIsoWeekday
        || (isoWeekday === targetIsoWeekday && hour >= currentSettings.diaryHour)
      return windowReached && !currentOverview.hasReview('weekly', weeklyKey)
    }
    const monthlyKey = periodKey('monthly', today)
    const isMonthlyReviewDue = (currentOverview: LifeSchedulerSnapshot, currentSettings: LifeSettings): boolean => {
      const windowReached = dayOfMonth > currentSettings.reviewMonthlyDay
        || (dayOfMonth === currentSettings.reviewMonthlyDay && hour >= currentSettings.diaryHour)
      return windowReached && !currentOverview.hasReview('monthly', monthlyKey)
    }

    const rawScheduleHours = Number.isFinite(settings.scheduleEvolveHours) ? settings.scheduleEvolveHours : 24
    const scheduleEvolveHours = Math.min(168, Math.max(4, Math.trunc(rawScheduleHours)))
    const scheduleMarker = scheduleEvolveHours < 24
      ? `schedule:${today}:${String(Math.floor(hour / scheduleEvolveHours))}`
      : `schedule:${today}`

    const slotCandidates: readonly {
      readonly slot: CompanionScheduleSlot
      readonly enabled: boolean
      readonly marker: string
      readonly kind: CompanionGenerationKind
      readonly targetDate: string
      readonly isDue: (snap: LifeSchedulerSnapshot, currentSettings: LifeSettings) => boolean
    }[] = [
      { slot: 'schedule', enabled: settings.scheduleEnabled, marker: scheduleMarker, kind: 'schedule', targetDate: today, isDue: isScheduleDue },
      { slot: 'dayplan', enabled: settings.dayplanEnabled && hour >= settings.dayplanHour, marker: `dayplan:${dayplanDate}`, kind: 'dayplan', targetDate: dayplanDate, isDue: isDayplanDue },
      { slot: 'diary', enabled: settings.diaryEnabled, marker: `diary:${today}`, kind: 'diary', targetDate: today, isDue: isDiaryDue },
      { slot: 'review-weekly', enabled: settings.reviewEnabled, marker: `review-weekly:${weeklyKey}`, kind: 'weekly', targetDate: today, isDue: isWeeklyReviewDue },
      { slot: 'review-monthly', enabled: settings.reviewEnabled, marker: `review-monthly:${monthlyKey}`, kind: 'monthly', targetDate: today, isDue: isMonthlyReviewDue },
    ]

    for (const candidate of slotCandidates) {
      if (!candidate.enabled || !candidate.isDue(overview, settings)) continue
      const outcome = await maybeSilent(candidate.slot, candidate.marker, candidate.kind, candidate.targetDate, candidate.isDue)
      if (outcome === 'abort-config') return
      if (outcome === 'abort-budget') break
    }

    // 解耦日记与睡前巩固重试：若当日已过 diaryHour 且尚未巩固过（即使日记已存在），独立检查并触发或排队做梦巩固。
    const postSettings = this.store.lifeSettings()
    const postAuto = normalizeAutoScheduleSettings(postSettings)
    if (
      !this.isInactive()
      && postAuto.autoScheduleEnabled
      && !this.store.silent()
      && this.store.currentVibePreset() !== 'focus-silent'
      && !isDesktopDndActive(this.ctx)
      && !isVoiceCallActive(this.ctx, postAuto.autoScheduleSessionId ?? undefined)
      && !isVoiceCallActive(this.ctx)
      && hour >= postSettings.diaryHour
    ) {
      const candidateIds: string[] = []
      const seenIds = new Set<string>()
      const addCandidate = (candidate: string | null | undefined): void => {
        const trimmed = candidate?.trim() ?? ''
        if (trimmed.length === 0 || seenIds.has(trimmed)) return
        seenIds.add(trimmed)
        candidateIds.push(trimmed)
      }
      addCandidate(postAuto.autoScheduleSessionId)
      for (const root of this.liveRoots()) {
        addCandidate(root.session.id)
      }
      if (candidateIds.length === 0) {
        addCandidate(this.resolveDreamSessionId(postAuto.autoScheduleSessionId ?? ''))
      }
      const memoryConsolidate = getOptionalService(this.ctx, 'avenloMemoryConsolidate')
      if (isRecord(memoryConsolidate) && typeof memoryConsolidate['listPendingPetSessionIds'] === 'function') {
        try {
          const rawPetIds: unknown = Reflect.apply(memoryConsolidate['listPendingPetSessionIds'], memoryConsolidate, [])
          if (Array.isArray(rawPetIds)) {
            for (const petSid of rawPetIds) {
              if (typeof petSid === 'string') addCandidate(petSid)
            }
          }
        } catch {
          // 忽略可选桌宠队列枚举异常，不阻断主会话睡前巩固。
        }
      }
      for (const dreamSessionId of candidateIds) {
        if (this.isInactive()) break
        if (this.lastDreamDayBySession.get(dreamSessionId) === today) continue
        if (this.dreamTimers.has(dreamSessionId)) continue
        const isPetDream = dreamSessionId.startsWith('avenlo-pet:')
        const root = isPetDream ? undefined : this.findLiveRoot(dreamSessionId)
        const petBlockedByBusyRoots = isPetDream
          && this.liveRoots().length > 0
          && !this.liveRoots().some(candidate => this.isRootIdle(candidate))
        if ((root !== undefined && !this.isRootIdle(root)) || petBlockedByBusyRoots) {
          this.pendingDreamSessions.add(dreamSessionId)
        } else {
          this.pendingDreamSessions.delete(dreamSessionId)
          await this.maybeConsolidateDream(dreamSessionId, safeNow)
        }
      }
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
    this.suppressedConfigError = undefined
    this.warnedConfigSignatures.clear()
    this.slotFailureCooldowns.clear()
    if (this.silentTimer !== undefined) {
      clearInterval(this.silentTimer)
      this.silentTimer = undefined
    }
    for (const timer of this.dreamTimers.values()) {
      clearTimeout(timer)
    }
    this.dreamTimers.clear()
    this.pendingDreamSessions.clear()
    this.lifetime.removeEventListener('abort', this.onAbort)
    for (const off of this.listeners.splice(0)) off()

    this.disposeTask = (async () => {
      await Promise.allSettled([
        this.inFlightCheckPromise,
        ...this.coalescedTriggers.values(),
      ])
      const subfiber = this.injectedSubfiber
      this.injectedSubfiber = undefined
      if (subfiber !== undefined) {
        try {
          await subfiber.dispose()
        } catch {
          // Ignore subfiber disposal errors during teardown.
        }
      }
      await this.serialize(async () => {
        const schedule = resolveScheduleService(this.ctx)
        if (schedule === undefined) {
          this.tracked.clear()
          return
        }
        const sessionId = normalizeAutoScheduleSettings(this.store.lifeSettings()).autoScheduleSessionId
        try {
          await this.removeAllManaged(schedule, sessionId)
        } catch {
          this.tracked.clear()
        }
      })
    })()
    return this.disposeTask
  }
}
