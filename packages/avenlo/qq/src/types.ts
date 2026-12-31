import type {} from 'node:buffer'
/** Nominal brand helper preventing accidental string substitution across QQ identifiers. */
export type Branded<T, B extends string> = T & { readonly __brand: B }
/** Validated QQ user or OpenID identifier. */
export type QqUserId = Branded<string, 'QqUserId'>
/** Validated QQ group identifier. */
export type QqGroupId = Branded<string, 'QqGroupId'>
/** Cross-plugin Cordis boolean silence broadcast event name. */
export const SILENT_CHANGED_EVENT = 'avenlo/silent-changed' as const
/** Cross-plugin Cordis panic-silence event name. */
export const PANIC_SILENT_EVENT = 'avenlo/panic-silent' as const
/** Daily token budget ceiling for idle video surfing. */
export const DAILY_SURF_TOKENS_CAP = 12_000 as const
/** Truncate a UTF-16 string without splitting a surrogate pair at the boundary.
 * @param input - Source text to truncate.
 * @param maxUnits - Maximum UTF-16 code units allowed.
 * @returns Surrogate-safe prefix of `input`.
 */
export function sliceUtf16Safe(input: string, maxUnits: number): string {
  const limit = Math.trunc(maxUnits)
  if (limit <= 0 || input.length === 0) return ''
  if (input.length <= limit) return input
  const hi = input.charCodeAt(limit - 1)
  const lo = input.charCodeAt(limit)
  return input.slice(0, hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? limit - 1 : limit)
}
/** Convert an untyped SQLite column or JSON frame primitive into a string without object coercion.
 * @param val - Raw unknown value from SQLite row or JSON frame.
 * @param fallback - Fallback string when `val` is nullish or non-primitive.
 * @returns Normalized string value.
 */
export function asSqlString(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return `${val}`
  return fallback
}

/** Validation pattern matching numeric QQ IDs (5–19 digits) or 6–64 character OpenIDs. */
export const QQ_ID_RE = /^(?:[1-9]\d{4,18}|[A-Za-z0-9_-]{6,64})$/u
/** Parse and brand a QQ user identifier.
 * @param raw - Raw user id from config or OneBot event.
 * @returns Validated branded user id.
 */
export function asQqUserId(raw: string | number): QqUserId {
  const s = `${raw}`.trim()
  if (!QQ_ID_RE.test(s)) throw new Error(`Invalid QQ user identifier: ${sliceUtf16Safe(s, 24)}`)
  return s as QqUserId
}
/** Parse and brand a QQ group identifier.
 * @param raw - Raw group id from OneBot event.
 * @returns Validated branded group id.
 */
export function asQqGroupId(raw: string | number): QqGroupId {
  const s = `${raw}`.trim()
  if (!QQ_ID_RE.test(s)) throw new Error(`Invalid QQ group identifier: ${sliceUtf16Safe(s, 24)}`)
  return s as QqGroupId
}
/** Exhaustiveness guard for discriminated unions.
 * @param value - Unreachable union branch.
 * @param label - Diagnostic prefix when reached at runtime.
 * @returns Never returns; throws an invariant error.
 */
export function assertNever(value: never, label = 'Unexpected variant'): never {
  throw new Error(`${label}: ${JSON.stringify(value)}`)
}
/** Three-tier memory isolation lens assigned to each QQ turn. */
export type MemoryLensTier = 'owner_main' | 'social_dm' | 'social_group'
/** Batch trust level controlling tool stripping and persona evidence eligibility. */
export type BatchTrust = 'owner_trusted' | 'untrusted_social'
/** Database partition key isolating owner memories from social DM and group memories. */
export type ScopeKey = 'owner_main' | `social_dm:qq:${string}` | `social_group:qq:${string}`
/** Agent preset selected for an inbound QQ batch. */
export type QqAgentPreset = 'avenlo-qq-owner' | 'avenlo-qq-social'
/** Host AttentionArbiter focus classification driving cross-surface delivery. */
export type AttentionFocusState = 'L0_CODING_FLOW' | 'L1_ACTIVE_CHAT' | 'L2_IDLE_TRANSITION' | 'L3_DEEP_IDLE' | 'DND_OR_CALL'
/** Normalized OneBot v11 message segment union. */
export type OneBotSegment =
  | { readonly type: 'text'; readonly data: { readonly text: string } }
  | {
    readonly type: 'image'
    readonly data: {
      readonly file: string
      readonly url?: string | undefined
      readonly sub_type?: number | undefined
      readonly summary?: string | undefined
      readonly emoji_id?: string | undefined
      readonly emoji_package_id?: number | undefined
      readonly key?: string | undefined
    }
  }
  | { readonly type: 'mface'; readonly data: { readonly emoji_package_id: number; readonly emoji_id: string; readonly key: string; readonly summary: string } }
  | { readonly type: 'record'; readonly data: { readonly file: string; readonly url?: string | undefined; readonly path?: string | undefined } }
  | { readonly type: 'video'; readonly data: { readonly file: string; readonly url?: string | undefined; readonly file_size?: string | number | undefined } }
  | { readonly type: 'json'; readonly data: { readonly data: string } }
  | { readonly type: 'reply'; readonly data: { readonly id: string; readonly qq?: string | number | undefined } }
  | { readonly type: 'at'; readonly data: { readonly qq: string } }
  | { readonly type: 'face'; readonly data: { readonly id: string } }
/** Normalized inbound QQ message frame emitted by the OneBot v11 client. */
export interface InboundQqMessage {
  readonly messageId: string
  readonly senderId: QqUserId
  readonly senderNickname: string
  readonly surface: 'qq_dm' | 'qq_group'
  readonly groupId?: QqGroupId | undefined
  readonly text: string
  readonly isMentionBot: boolean
  readonly isReplyToBot: boolean
  readonly receivedAtMs: number
  readonly segments: readonly OneBotSegment[]
}
/** Normalized inbound OneBot v11 poke (`notice.notify.poke`) event. */
export interface InboundQqPokeEvent {
  readonly surface: 'qq_dm' | 'qq_group'
  readonly senderId: QqUserId
  readonly targetId: QqUserId
  readonly groupId?: QqGroupId | undefined
  readonly receivedAtMs: number
}
/** Resolved security principal and memory scope for an inbound QQ batch. */
export interface QqTurnPrincipal {
  readonly surface: 'qq_dm' | 'qq_group'
  readonly lens: MemoryLensTier
  readonly scopeKey: ScopeKey
  readonly preset: QqAgentPreset
  readonly batchTrust: BatchTrust
  readonly primarySenderId: QqUserId
  readonly groupId?: QqGroupId | undefined
  readonly containsNonOwner: boolean
  readonly distinctSpeakers: number
  readonly isVerifiedOwner?: boolean | undefined
}
/** Minimal synchronous prepared statement contract matching `node:sqlite`. */
export interface SqlStatementLike {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Array<Record<string, unknown>>
}
/** Minimal synchronous SQLite database handle matching `node:sqlite` `DatabaseSync`. */
export interface SqlDatabaseLike {
  readonly isTransaction?: boolean | undefined
  exec(sql: string): void
  prepare(sql: string): SqlStatementLike
}
/** Statement factory passed into `AvenloCoreDbPort` transaction callbacks. */
export type SqlPrepareFn = (sql: string) => SqlStatementLike
/** Shared `$DSH_HOME/avenlo/avenlo-core.sqlite` WAL port provided by `ctx.avenloCoreDb`. */
export interface AvenloCoreDbPort {
  readonly dbPath?: string | undefined
  withRead<T>(fn: (db: SqlDatabaseLike, prepare: SqlPrepareFn) => T, fallback: T): T
  withImmediateTx<T>(fn: (db: SqlDatabaseLike, prepare: SqlPrepareFn) => T): T
  notifyDomainChanged?(domain: string, detail?: Record<string, unknown>): void
}
/** Accepted SQLite backing store: either `ctx.avenloCoreDb` port or raw `DatabaseSync`. */
export type AvenloSqlSource = AvenloCoreDbPort | SqlDatabaseLike
/** Unified transaction-safe SQL execution facade avoiding nested `BEGIN IMMEDIATE`. */
export interface SqlRunner {
  execDdl(ddl: string): void
  read<T>(fn: (prepare: SqlPrepareFn, db: SqlDatabaseLike) => T, fallback: T): T
  writeTx<T>(fn: (prepare: SqlPrepareFn, db: SqlDatabaseLike) => T, notifyDomain?: string): T
  notifyDomain(domain: string, detail?: Record<string, unknown>): void
}

const activePortTxBySource = new WeakMap<
  AvenloCoreDbPort,
  { readonly db: SqlDatabaseLike; readonly prepare: SqlPrepareFn; depth: number; spSeq: number; readonly pendingDomains: Set<string> }
>()
const activePortTxDepthByDb = new WeakMap<SqlDatabaseLike, number>()
const activeRawTxByDb = new WeakMap<SqlDatabaseLike, { depth: number; spSeq: number }>()

/** Report whether `db` is currently executing inside an active SQLite write transaction.
 * @param db - SQLite database handle to inspect.
 * @returns `true` when `db` is inside an active write transaction.
 */
export function isInActiveWriteTx(db: SqlDatabaseLike): boolean {
  return db.isTransaction === true || activeRawTxByDb.has(db) || (activePortTxDepthByDb.get(db) ?? 0) > 0
}

function runWithSavepoint<T>(db: SqlDatabaseLike, spName: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${spName}`)
  try {
    const out = fn()
    db.exec(`RELEASE SAVEPOINT ${spName}`)
    return out
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
      db.exec(`RELEASE SAVEPOINT ${spName}`)
    } catch (rbErr) {
      console.warn(`[avenlo-qq] nested savepoint rollback failed (${spName}): ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`)
    }
    throw err
  }
}

function isCoreDbPort(source: AvenloSqlSource): source is AvenloCoreDbPort {
  return 'withImmediateTx' in source && typeof source.withImmediateTx === 'function'
}
/** Wrap `ctx.avenloCoreDb` (`AvenloCoreDbPort`) or a raw `node:sqlite` handle into a transaction-safe runner.
 * @param source - Host database port or standalone `SqlDatabaseLike` instance.
 * @returns Dual-mode SQL runner without nested `BEGIN IMMEDIATE` collisions.
 */
export function resolveSqlRunner(source: AvenloSqlSource): SqlRunner {
  if (isCoreDbPort(source)) {
    return {
      execDdl(ddl) { source.withImmediateTx((db) => { db.exec(ddl) }) },
      read(fn, fallback) {
        const active = activePortTxBySource.get(source)
        if (active) return fn(active.prepare, active.db)
        return source.withRead((db, prepare) => fn(prepare, db), fallback)
      },
      writeTx(fn, notifyDomain) {
        const existing = activePortTxBySource.get(source)
        if (existing) {
          const spName = `sp_qq_${existing.depth}_${++existing.spSeq}`
          existing.depth += 1
          try {
            const out = runWithSavepoint(existing.db, spName, () => fn(existing.prepare, existing.db))
            if (notifyDomain) existing.pendingDomains.add(notifyDomain)
            return out
          } finally {
            existing.depth -= 1
          }
        }
        const pendingDomains = new Set<string>()
        const result = source.withImmediateTx((db, prepare) => {
          activePortTxBySource.set(source, { db, prepare, depth: 1, spSeq: 0, pendingDomains })
          activePortTxDepthByDb.set(db, (activePortTxDepthByDb.get(db) ?? 0) + 1)
          try {
            const out = fn(prepare, db)
            if (notifyDomain) pendingDomains.add(notifyDomain)
            return out
          } finally {
            const nextDepth = (activePortTxDepthByDb.get(db) ?? 1) - 1
            if (nextDepth <= 0) activePortTxDepthByDb.delete(db)
            else activePortTxDepthByDb.set(db, nextDepth)
            activePortTxBySource.delete(source)
          }
        })
        for (const domain of pendingDomains) source.notifyDomainChanged?.(domain)
        return result
      },
      notifyDomain(domain, detail) {
        source.notifyDomainChanged?.(domain, detail)
      },
    }
  }
  const prepare: SqlPrepareFn = sql => source.prepare(sql)
  return {
    execDdl(ddl) { source.exec(ddl) },
    read(fn) { return fn(prepare, source) },
    notifyDomain() {
      // Standalone raw DatabaseSync has no cross-domain event bus.
    },
    writeTx(fn) {
      const existing = activeRawTxByDb.get(source)
      if (existing) {
        const spName = `sp_qq_${existing.depth}_${++existing.spSeq}`
        existing.depth += 1
        try {
          return runWithSavepoint(source, spName, () => fn(prepare, source))
        } finally {
          existing.depth -= 1
        }
      }
      activeRawTxByDb.set(source, { depth: 1, spSeq: 0 })
      source.exec('BEGIN IMMEDIATE')
      try {
        const out = fn(prepare, source)
        source.exec('COMMIT')
        return out
      } catch (err) {
        source.exec('ROLLBACK')
        throw err
      } finally {
        activeRawTxByDb.delete(source)
      }
    },
  }
}
/** Scoped logger subset used by `@deepseek-ai/dsh-avenlo-qq`. */
export interface LoggerLike { info?(message: string): void; warn?(message: string): void; error?(message: string): void }
/** Stream request contract matching `LlmStreamInputPort` in `@deepseek-ai/dsh-avenlo-companion`. */
export interface DshLlmStreamParams {
  readonly provider: string
  readonly model: string
  readonly system: string
  readonly messages: ReadonlyArray<{ readonly role: 'user' | 'assistant'; readonly content: readonly unknown[] }>
  readonly maxTokens: number
  readonly signal: AbortSignal
  readonly reasoningEffort?: string | undefined
  readonly sessionId?: string | undefined
}
/** Stream chunk contract emitted by `ctx.llm.stream` / `prepareCall(...).stream*`. */
export interface DshLlmStreamChunk {
  readonly type: string
  readonly text?: string | undefined
  readonly block?: { readonly type: string; readonly text?: string | undefined } | undefined
  readonly usage?: {
    readonly inputTokens?: number | undefined
    readonly cacheReadTokens?: number | undefined
    readonly cacheWriteTokens?: number | undefined
    readonly reasoningTokens?: number | undefined
    readonly outputTokens?: number | undefined
    readonly totalTokens?: number | undefined
  } | undefined
  readonly reason?: {
    readonly kind?: string | undefined
    readonly failure?: { readonly code?: string | undefined; readonly message?: string | undefined } | undefined
  } | undefined
}
/** Prepared call handle returned by `DshLlmServiceLike.prepareCall`. */
export interface DshPreparedLlmCallLike {
  readonly config: Record<string, unknown>
  stream(input: Record<string, unknown>): AsyncIterable<DshLlmStreamChunk>
}
/** Host LLM capability inspection and generation seam used by the vision router and turn pipeline. */
export interface DshLlmServiceLike {
  readonly available?: boolean | undefined
  listProviders?(): ReadonlyArray<{ readonly id: string }>
  listModels?(provider: string): Promise<ReadonlyArray<{
    readonly id: string
    readonly inputModalities?: readonly string[] | undefined
    readonly supportedReasoningEfforts?: readonly string[] | undefined
    readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
  }>>
  resolveModelInfo?(provider: string, model: string): Promise<{
    readonly inputModalities?: readonly string[] | undefined
    readonly supportedReasoningEfforts?: readonly string[] | undefined
    readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
  } | null | undefined>
  stream?(params: DshLlmStreamParams): AsyncIterable<DshLlmStreamChunk>
  prepareCall?(
    options: { readonly provider: string; readonly model: string; readonly maxTokens?: number },
    signal: AbortSignal,
    configure?: unknown,
  ): Promise<DshPreparedLlmCallLike>
  generate?(req: {
    readonly provider: string
    readonly model: string
    readonly content: readonly unknown[]
    readonly maxTokens: number
    readonly reasoningEffort?: string | undefined
    readonly systemPrompt?: string | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<{ readonly text: string; readonly finishReason?: string | undefined; readonly reasoningTokens?: number | undefined }>
}
/** Host attachment admission gate ensuring multimodal payloads pass size/MIME checks. */
export interface DshAttachmentsServiceLike { admitPromptContent(content: readonly unknown[]): Promise<readonly unknown[]> }
/** Host local speech-to-text bridge matching `avenloVoiceAsr` in `@deepseek-ai/dsh-avenlo-voice`. */
export interface VoiceAsrServiceLike { transcribe(pcm16: Buffer, signal: AbortSignal): Promise<string> }
/** Host Cordis context shape consumed by `@deepseek-ai/dsh-avenlo-qq`. */
export interface DshHostContextLike {
  readonly avenloCoreDb?: AvenloSqlSource | undefined
  readonly invocation?: { readonly peer: { readonly principal: { readonly kind: string } } } | undefined
  readonly avenloAttentionArbiter?: {
    getFocusLevel(nowMs?: number): AttentionFocusState
    afkDurationMs?(nowMs?: number): number
    registerProactiveDeliveryChannel?(channel: {
      readonly id: string
      routeAndDeliver(input: {
        readonly eventKey: string
        readonly category: string
        readonly text: string
        readonly focusState: AttentionFocusState
        readonly afkMinutes: number
        readonly hasActiveVoiceCall: boolean
        readonly nowMs: number
      }): Promise<{
        readonly delivered: boolean
        readonly surface: 'desktop_pet' | 'qq_owner_dm' | 'suppressed'
        readonly eventKey: string
        readonly reason?: string | undefined
      }>
      confirmDesktopDelivery?(eventKey: string, delivered: boolean, nowMs?: number): void
    }): () => void
  } | undefined
  readonly avenloReminderSpeech?: { synthesize(text: string, signal: AbortSignal): Promise<Buffer> } | undefined
  readonly avenloVoicePresence?: { hasActiveCall(sessionId?: string): boolean } | undefined
  readonly avenloVoiceAsr?: VoiceAsrServiceLike | undefined
  readonly avenloMemoryDigest?: {
    readonly recallOwnerGlobal?: ((
      query: string,
      limit?: number,
      options?: { readonly excludeQqBridged?: boolean },
    ) => ReadonlyArray<{
      readonly id: string
      readonly category: string
      readonly text: string
    }>) | undefined
  } | undefined
  readonly llm?: DshLlmServiceLike | undefined
  readonly agentDefaultModel?: { currentSelection(): { readonly provider?: string; readonly model?: string } | undefined } | undefined
  readonly attachments?: DshAttachmentsServiceLike | undefined
  get?(name: string): unknown
  effect?(fn: () => () => void): void
  on?(
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { readonly global?: boolean; readonly prepend?: boolean },
  ): () => void
  emit?(event: string, ...args: unknown[]): void
  logger?(scope: string): LoggerLike
}
/** OneBot v11 WebSocket connection lifecycle status. */
export type QqGatewayStatus = 'connected' | 'reconnecting' | 'disconnected' | 'disabled'
/** Active proactive delivery target selected by the owner. */
export type QqDeliveryTarget = 'desktop_pet' | 'qq_owner_dm' | 'silent'
/** Group auto-reply trigger strategy selected by the owner. */
export type QqGroupReplyMode = 'mention' | 'smart' | 'all'
/** Outbound QQ text-vs-voice reply frequency preference selected by the owner. */
export type QqVoiceReplyMode = 'text_only' | 'rare' | 'balanced' | 'frequent' | 'voice_first'
/** Owner QQ-to-Desktop Agent remote task trigger mode (`'off'` by default). */
export type QqOwnerAgentMode = 'off' | 'explicit' | 'auto'
/** Lifecycle status of the latest owner QQ-triggered desktop Agent task. */
export type QqOwnerAgentTaskState = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout'
/** Live task snapshot exposed to the QQ settings UI for remote desktop Agent execution. */
export interface QqOwnerAgentTaskStatus {
  readonly status: QqOwnerAgentTaskState
  readonly taskId?: string | undefined
  readonly sessionId?: string | undefined
  readonly summary?: string | undefined
  readonly startedAtMs?: number | undefined
  readonly updatedAtMs?: number | undefined
}
/** Selectable live desktop root session option exposed to the QQ settings UI. */
export interface QqAgentSessionOption {
  readonly id: string
  readonly label: string
}
/** Receipt returned by `cancelOwnerAgentTask`. */
export interface QqOwnerAgentCancelReceipt {
  readonly cancelled: boolean
  readonly reason: string
  readonly task: QqOwnerAgentTaskStatus
}
/** Contact or group trust classification enforced for QQ replies, pokes, and sends. */
export type QqContactTrustStatus = 'known' | 'allowlisted' | 'blocked'
/** Cloud TTS backend identifier exposed in Companion settings. */
export type QqTtsBackend = 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'
/** Video surf observation depth classification recorded in `companion_surf_log`. */
export type QqSurfWatchMode = 'frames_vision' | 'videoshot_only' | 'metadata_only' | 'chat_link'
/** Optional platform selector passed to `triggerSurfNow`. */
export interface QqSurfTriggerInput {
  readonly platform?: 'auto' | 'bilibili' | 'douyin' | undefined
}
/** Conversation summary row returned by `listConversations` and `syncContacts`. */
export interface QqConversationSummary {
  readonly scopeKey: string
  readonly targetType: 'private' | 'group'
  readonly targetId: string
  readonly displayName: string
  readonly trustStatus: QqContactTrustStatus
  readonly lastMessage: string
  readonly lastAt: number
  readonly messageCount: number
  readonly isOwner?: boolean | undefined
}
/** Stored QQ chat message item returned by `listMessages`. */
export interface QqChatMessageItem {
  readonly id: string
  readonly scopeKey: string
  readonly direction: 'in' | 'out'
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly quoteText?: string | undefined
  readonly createdAt: number
}
/** Contact and group sync receipt returned by `syncContacts`. */
export interface QqContactSyncResult {
  readonly friendsCount: number
  readonly groupsCount: number
  readonly syncedAt: number
  readonly conversations: readonly QqConversationSummary[]
}
/** Receipt returned by `sendManualMessage` upon OneBot delivery. */
export interface QqManualSendReceipt {
  readonly sent: true
  readonly scopeKey: string
  readonly messageId: string
  readonly sentAt: number
}
/** Outcome returned by `pushTestNudge`. */
export interface QqTestPushReceipt {
  readonly delivered: boolean
  readonly reason: string
  readonly targetQq: string
  readonly sentAt: number
}
/** Live status and tension telemetry for scheduled QQ proactive owner reachouts. */
export interface QqProactiveReachoutStatus {
  readonly enabled: boolean
  readonly tension: number
  readonly threshold: number
  readonly ratePerMin: number
  readonly minIntervalMinutes: number
  readonly quietStartHour: number
  readonly quietEndHour: number
  readonly inQuietHours: boolean
  readonly lastSentAtMs: number | null
  readonly lastReason: string | null
}
/** Outcome returned by `triggerProactiveReachoutNow` and scheduled proactive ticks. */
export interface QqProactiveReachoutReceipt {
  readonly sent: boolean
  readonly reason: string
  readonly text?: string | undefined
  readonly sentAtMs?: number | undefined
  readonly status: QqProactiveReachoutStatus
}
/** Transparent view of a learned QQ memory or social impression row. */
export interface QqLearnedMemoryItem {
  readonly id: number
  readonly scopeKey: string
  readonly scopeType: 'owner_main' | 'social_dm' | 'social_group'
  readonly displayName: string
  readonly content: string
  readonly originTrust: string
  readonly tags: readonly string[]
  readonly bridgedToCore: boolean
  readonly createdAtMs: number
}
/** Filter input passed to `listQqMemories`. */
export interface QqListMemoriesInput {
  readonly scopeKey?: string | undefined
  readonly query?: string | undefined
  readonly limit?: number | undefined
}
/** Input payload passed to `deleteQqMemory`. */
export interface QqDeleteMemoryInput {
  readonly id: number
}
/** Input payload passed to `extractQqMemoriesNow`. */
export interface QqExtractMemoriesInput {
  readonly scopeKey: string
}
/** Result returned by `extractQqMemoriesNow`. */
export interface QqExtractMemoriesResult {
  readonly extracted: number
  readonly items: readonly QqLearnedMemoryItem[]
  readonly reason: string
}
/** Structured RPC result envelope returned across `avenloQq` `@Remote` methods. */
export type RpcResult<T, C extends string = string> =
  | { readonly ok: true; readonly value: T }
  | {
    readonly ok: false
    readonly code: C
    readonly message: string
    readonly currentRevision?: number | undefined
    readonly fieldErrors?: Record<string, string> | undefined
  }
/** Masked overview snapshot rendered by the QQ Companion workbench tab. */
export interface QqCompanionUiOverview {
  readonly availability: 'available' | 'unavailable'
  readonly unavailableReason?: string | undefined
  readonly revision: number
  readonly gatewayStatus: QqGatewayStatus
  readonly maskedBotQq: string
  readonly maskedOwnerQq: string
  readonly wsUrl: string
  readonly hasOneBotToken: boolean
  readonly activeDeliveryTarget: QqDeliveryTarget
  readonly silentLatchActive: boolean
  readonly ttsConfig: {
    readonly backend: QqTtsBackend
    readonly voiceId: string
    readonly speechRate: number
    readonly hasApiKey: boolean
    readonly nativeSilkAvailable?: boolean | undefined
  }
  readonly surfConfig: {
    readonly enabled: boolean
    readonly publicCommentLockedOff: true
    readonly biliPausedUntilMs: number | null
    readonly douyinPausedUntilMs?: number | null | undefined
    readonly dailyTokensUsed: number
    readonly dailyTokensCap: typeof DAILY_SURF_TOKENS_CAP
    readonly frameCount?: number | undefined
  }
  readonly surfStatus: QqSurfRuntimeStatus
  readonly counts: { readonly stickersTotal: number; readonly peersTotal: number; readonly surfLogsToday: number }
  readonly autoReplyEnabled?: boolean | undefined
  readonly groupReplyMode?: QqGroupReplyMode | undefined
  readonly voiceReplyMode?: QqVoiceReplyMode | undefined
  readonly allowStrangerPrivate?: boolean | undefined
  readonly pokeBackEnabled?: boolean | undefined
  readonly biliShareToOwnerEnabled?: boolean | undefined
  readonly bubbleHumanizeEnabled?: boolean | undefined
  readonly proactiveReachoutEnabled?: boolean | undefined
  readonly proactiveMinIntervalMinutes?: number | undefined
  readonly proactiveQuietStartHour?: number | undefined
  readonly proactiveQuietEndHour?: number | undefined
  readonly proactiveThreshold?: number | undefined
  readonly proactiveRate?: number | undefined
  readonly proactiveStatus?: QqProactiveReachoutStatus | undefined
  readonly ownerAgentMode?: QqOwnerAgentMode | undefined
  readonly ownerAgentSessionId?: string | null | undefined
  readonly ownerAgentTask?: QqOwnerAgentTaskStatus | undefined
  readonly availableAgentSessions?: readonly QqAgentSessionOption[] | undefined
}
/** Runtime status snapshot for idle Bilibili surfing exposed in `QqCompanionUiOverview`. */
export interface QqSurfRuntimeStatus {
  readonly enabled: boolean
  readonly pausedUntilMs: number | null
  readonly douyinPausedUntilMs?: number | null | undefined
  readonly lastSurfAt: number | null
  readonly lastReason: string | null
  readonly running: boolean
}
/** Result payload returned by `triggerSurfNow`. */
export interface QqSurfTriggerResult {
  readonly surfed: boolean
  readonly reason: string
  readonly entry?: QqSurfItem | undefined
  readonly surfStatus: QqSurfRuntimeStatus
}
/** Input payload passed to `importLocalNapCat`. */
export interface QqLocalNapCatImportInput {
  readonly sourcePath: string
}
/** CAS-guarded settings mutation payload submitted from `QqCompanionPane`. */
export interface QqSettingsSaveRequest {
  readonly expectedRevision: number
  readonly wsUrl?: string | undefined
  readonly botQq?: string | undefined
  readonly ownerQq?: string | undefined
  readonly oneBotToken?: string | undefined
  readonly clearOneBotToken?: boolean | undefined
  readonly activeDeliveryTarget?: QqDeliveryTarget | undefined
  readonly ttsBackend?: QqTtsBackend | undefined
  readonly ttsVoiceId?: string | undefined
  readonly ttsSpeechRate?: number | undefined
  readonly ttsApiKey?: string | undefined
  readonly clearTtsApiKey?: boolean | undefined
  readonly surfEnabled?: boolean | undefined
  readonly surfFrameCount?: number | undefined
  readonly autoReplyEnabled?: boolean | undefined
  readonly groupReplyMode?: QqGroupReplyMode | undefined
  readonly voiceReplyMode?: QqVoiceReplyMode | undefined
  readonly allowStrangerPrivate?: boolean | undefined
  readonly pokeBackEnabled?: boolean | undefined
  readonly biliShareToOwnerEnabled?: boolean | undefined
  readonly bubbleHumanizeEnabled?: boolean | undefined
  readonly proactiveReachoutEnabled?: boolean | undefined
  readonly proactiveMinIntervalMinutes?: number | undefined
  readonly proactiveQuietStartHour?: number | undefined
  readonly proactiveQuietEndHour?: number | undefined
  readonly proactiveThreshold?: number | undefined
  readonly proactiveRate?: number | undefined
  readonly ownerAgentMode?: QqOwnerAgentMode | undefined
  readonly ownerAgentSessionId?: string | null | undefined
}
/** Query filter passed to `listStickers`. */
export interface QqStickerFilter {
  readonly query?: string | undefined
  readonly tag?: string | undefined
  readonly onlyPinned?: boolean | undefined
  readonly onlyNoRandom?: boolean | undefined
}
/** Browser-safe sticker card projection. */
export interface QqStickerRecord {
  readonly id: string
  readonly caption: string
  readonly tags: readonly string[]
  readonly noRandom: boolean
  readonly pinManual: boolean
  readonly sizeBytes: number
  readonly usageCount: number
  readonly updatedAtMs: number
  readonly previewDataUrl?: string | undefined
}
/** Browser-safe idle video surfing log item. */
export interface QqSurfItem {
  readonly id: string
  readonly platform: 'bilibili' | 'douyin'
  readonly title: string
  readonly summary: string
  readonly moodTag: string
  readonly createdAtMs: number
  readonly tokensUsed: number
  readonly simulatedSurf: true
  readonly publicCommentSent: false
  readonly videoId?: string | undefined
  readonly url?: string | undefined
  readonly author?: string | undefined
  readonly durationSec?: number | undefined
  readonly watchMode?: QqSurfWatchMode | undefined
  readonly framesSampled?: number | undefined
  readonly frameTimestampsSec?: readonly number[] | undefined
  readonly sharedToOwner?: boolean | undefined
}
/** Browser-safe isolated social DM/group profile summary. */
export interface QqPeerProfile {
  readonly scopeKey: string
  readonly scopeType: 'social_dm' | 'social_group'
  readonly displayName: string
  readonly maskedPeerId: string
  readonly interactionCount: number
  readonly lastActiveAtMs: number
  readonly summaryNote: string
  readonly isolatedFromOwnerMain: true
}
/** Input payload for `auditionVoice`. */
export interface QqVoiceAuditionInput {
  readonly backend: QqTtsBackend
  readonly voiceId: string
  readonly speechRate: number
  readonly sampleText?: string | undefined
}
/** Patch payload for `updateSticker`. */
export interface QqStickerPatchInput {
  readonly caption?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly noRandom?: boolean | undefined
  readonly pinManual?: boolean | undefined
}
/** Input payload for `uploadSticker`. */
export interface QqStickerUploadInput {
  readonly fileName: string
  readonly dataBase64: string
  readonly caption?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly noRandom?: boolean | undefined
}
/** Panic-silent receipt payload returned by `triggerPanicSilent`. */
export interface QqPanicSilentReceipt {
  readonly silent: true
  readonly activeDeliveryTarget: 'silent'
  readonly triggeredAtMs: number
  readonly elapsedMs: number
  readonly eventName: typeof SILENT_CHANGED_EVENT
}
/** Lifecycle phase of QQ NapCat provisioning and QR authentication. */
export type QqLoginPhase =
  | 'idle'
  | 'need_provision'
  | 'generating_qrcode'
  | 'waiting_qrcode'
  | 'qrcode_scanned'
  | 'initializing'
  | 'reconnecting'
  | 'offline'
  | 'ready'
/** Background NapCat install job state. */
export type QqInstallJobState = 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
/** Bilibili Passport QR login phase. */
export type QqBiliLoginPhase = 'idle' | 'waiting' | 'scanned' | 'expired' | 'ok'
/** Cached QQ quick-login entry exposed to the companion login UI. */
export interface QqQuickLoginItem {
  readonly uin: string
  readonly maskedUin: string
  readonly nickname: string
}
/** Masked snapshot of QQ NapCat provisioning, QR login, and Bilibili QR login state. */
export interface QqLoginStateSnapshot {
  readonly safetyAcknowledged: boolean
  readonly mode: 'managed' | 'external'
  readonly platformSupported: boolean
  readonly qq: {
    readonly installed: boolean
    readonly running: boolean | null
  }
  readonly napcat: {
    readonly installed: boolean
    readonly running: boolean
    readonly version: string
    readonly assetKind?: 'shell' | 'node' | undefined
    readonly webuiPort: number
    readonly onebotPort: number
    readonly webuiUrl: string
    readonly mirrorBase: string
    readonly hasWebuiToken: boolean
    readonly lastError: string
    readonly lastErrorCode: string
  }
  readonly installJob: {
    readonly state: QqInstallJobState
    readonly stage: string
    readonly percent: number
    readonly log: string
  }
  readonly login: {
    readonly phase: QqLoginPhase
    readonly isLogin: boolean
    readonly qrDataUrl: string
    readonly error: string
    readonly maskedUin: string
    readonly nickname: string
    readonly quickList: readonly QqQuickLoginItem[]
  }
  readonly bili: {
    readonly loggedIn: boolean
    readonly maskedUid: string
    readonly uname: string
    readonly phase: QqBiliLoginPhase
    readonly qrDataUrl: string
    readonly qrKey: string
    readonly error: string
  }
}
/** Supported owner-initiated login workflow action identifiers. */
export type QqLoginActionKind =
  | 'ack_safety'
  | 'qq_connect'
  | 'qq_install_cancel'
  | 'qq_start'
  | 'qq_stop'
  | 'qq_kill_and_start'
  | 'qq_switch_account'
  | 'qq_qr_refresh'
  | 'qq_poll'
  | 'qq_quick_login'
  | 'qq_set_mode'
  | 'bili_qr_start'
  | 'bili_qr_poll'
  | 'bili_logout'
/** Input payload passed to `performLoginAction`. */
export interface QqLoginActionInput {
  readonly action: QqLoginActionKind
  readonly acknowledged?: boolean | undefined
  readonly asset?: 'shell' | 'node' | undefined
  readonly forceReinstall?: boolean | undefined
  readonly uin?: string | undefined
  readonly mode?: 'managed' | 'external' | undefined
  readonly webuiUrl?: string | undefined
  readonly webuiToken?: string | undefined
  readonly clearWebuiToken?: boolean | undefined
  readonly mirrorBase?: string | undefined
  readonly clearMirrorBase?: boolean | undefined
  readonly qrKey?: string | undefined
}
/** Internal login coordinator contract consumed by `createQqCompanionUiRemote`. */
export interface QqLoginController {
  getLoginState(): Promise<QqLoginStateSnapshot>
  performLoginAction(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE'>>
  importLocalNapCat(
    input: QqLocalNapCatImportInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE'>>
}
/** Owner-authenticated Remote service contract mounted under `remote.avenloQq`. */
export interface QqCompanionUiRemote {
  getOverview(): Promise<RpcResult<QqCompanionUiOverview, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  saveSettings(
    input: QqSettingsSaveRequest,
  ): Promise<RpcResult<QqCompanionUiOverview, 'REVISION_CONFLICT' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  auditionVoice(
    input: QqVoiceAuditionInput,
  ): Promise<RpcResult<{ durationMs: number; mimeType: 'audio/wav'; audioBase64: string }, 'VALIDATION_ERROR' | 'MISSING_API_KEY' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listStickers(filter?: QqStickerFilter): Promise<RpcResult<QqStickerRecord[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  uploadSticker(
    input: QqStickerUploadInput,
  ): Promise<RpcResult<QqStickerRecord, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  updateSticker(id: string, patch: QqStickerPatchInput): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>>
  deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>>
  listSurfAndSocialLedger(): Promise<RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  clearSocialScope(scopeKey: string): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>>
  triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>>
  getLoginState(): Promise<RpcResult<QqLoginStateSnapshot, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  performLoginAction(
    input: QqLoginActionInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'SAFETY_REQUIRED' | 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  importLocalNapCat(
    input: QqLocalNapCatImportInput,
  ): Promise<RpcResult<QqLoginStateSnapshot, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  triggerSurfNow(
    input?: QqSurfTriggerInput,
  ): Promise<RpcResult<QqSurfTriggerResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listConversations(): Promise<RpcResult<QqConversationSummary[], 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listMessages(
    input: { scopeKey: string; limit?: number },
  ): Promise<RpcResult<QqChatMessageItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  syncContacts(): Promise<RpcResult<QqContactSyncResult, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  sendManualMessage(
    input: { targetType: 'private' | 'group'; targetId: string; text: string },
  ): Promise<RpcResult<QqManualSendReceipt, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  setContactTrust(
    input: { scopeKey: string; trustStatus: QqContactTrustStatus },
  ): Promise<RpcResult<{ scopeKey: string; trustStatus: QqContactTrustStatus }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  pushTestNudge(input?: { text?: string }): Promise<RpcResult<QqTestPushReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  triggerProactiveReachoutNow(): Promise<RpcResult<QqProactiveReachoutReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  listQqMemories(
    input?: QqListMemoriesInput,
  ): Promise<RpcResult<readonly QqLearnedMemoryItem[], 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  deleteQqMemory(
    input: QqDeleteMemoryInput,
  ): Promise<RpcResult<{ readonly deleted: boolean }, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  extractQqMemoriesNow(
    input: QqExtractMemoriesInput,
  ): Promise<RpcResult<QqExtractMemoriesResult, 'VALIDATION_ERROR' | 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  cancelOwnerAgentTask(): Promise<RpcResult<QqOwnerAgentCancelReceipt, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
}
