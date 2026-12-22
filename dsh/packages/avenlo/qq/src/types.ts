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

const QQ_ID_RE = /^(?:[1-9]\d{4,18}|[A-Za-z0-9_-]{6,64})$/u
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
}
/** Minimal synchronous prepared statement contract matching `node:sqlite`. */
export interface SqlStatementLike {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Array<Record<string, unknown>>
}
/** Minimal synchronous SQLite database handle matching `node:sqlite` `DatabaseSync`. */
export interface SqlDatabaseLike { exec(sql: string): void; prepare(sql: string): SqlStatementLike }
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
  read<T>(fn: (prepare: SqlPrepareFn) => T, fallback: T): T
  writeTx<T>(fn: (prepare: SqlPrepareFn, db: SqlDatabaseLike) => T, notifyDomain?: string): T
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
      read(fn, fallback) { return source.withRead((_db, prepare) => fn(prepare), fallback) },
      writeTx(fn, notifyDomain) {
        const result = source.withImmediateTx((db, prepare) => fn(prepare, db))
        if (notifyDomain) source.notifyDomainChanged?.(notifyDomain)
        return result
      },
    }
  }
  const prepare: SqlPrepareFn = sql => source.prepare(sql)
  let txDepth = 0
  return {
    execDdl(ddl) { source.exec(ddl) },
    read(fn) { return fn(prepare) },
    writeTx(fn) {
      if (txDepth > 0) return fn(prepare, source)
      txDepth += 1
      source.exec('BEGIN IMMEDIATE')
      try {
        const out = fn(prepare, source)
        source.exec('COMMIT')
        return out
      } catch (err) {
        source.exec('ROLLBACK')
        throw err
      } finally {
        txDepth -= 1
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
  readonly messages: ReadonlyArray<{ readonly role: 'user'; readonly content: readonly unknown[] }>
  readonly maxOutputTokens: number
  readonly signal: AbortSignal
  readonly reasoningEffort?: string | undefined
}
/** Host LLM capability inspection and generation seam used by the vision router. */
export interface DshLlmServiceLike {
  resolveModelInfo?(provider: string, model: string): Promise<{
    readonly inputModalities?: readonly string[] | undefined
    readonly supportedReasoningEfforts?: readonly string[] | undefined
    readonly reasoning?: { readonly efforts?: ReadonlyArray<string | { readonly id: string }> | undefined } | undefined
  } | null | undefined>
  stream?(params: DshLlmStreamParams): AsyncIterable<{
    readonly type: string
    readonly text?: string | undefined
    readonly reason?: {
      readonly kind?: string | undefined
      readonly failure?: { readonly code?: string | undefined; readonly message?: string | undefined } | undefined
    } | undefined
  }>
  generate?(req: {
    readonly provider: string
    readonly model: string
    readonly content: readonly unknown[]
    readonly maxTokens: number
    readonly reasoningEffort?: string | undefined
    readonly systemPrompt?: string | undefined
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
  readonly avenloAttentionArbiter?: { getFocusLevel(nowMs?: number): AttentionFocusState; afkDurationMs?(): number } | undefined
  readonly avenloReminderSpeech?: { synthesize(text: string, signal: AbortSignal): Promise<Buffer> } | undefined
  readonly avenloVoicePresence?: { hasActiveCall(sessionId?: string): boolean } | undefined
  readonly avenloVoiceAsr?: VoiceAsrServiceLike | undefined
  readonly llm?: DshLlmServiceLike | undefined
  readonly attachments?: DshAttachmentsServiceLike | undefined
  effect?(fn: () => () => void): void
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  emit?(event: string, ...args: unknown[]): void
  logger?(scope: string): LoggerLike
}
/** OneBot v11 WebSocket connection lifecycle status. */
export type QqGatewayStatus = 'connected' | 'reconnecting' | 'disconnected' | 'disabled'
/** Active proactive delivery target selected by the owner. */
export type QqDeliveryTarget = 'desktop_pet' | 'qq_owner_dm' | 'silent'
/** Cloud TTS backend identifier exposed in Companion settings. */
export type QqTtsBackend = 'edge-whale' | 'breeze' | 'bailian' | 'doubao-seed-2'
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
  readonly ttsConfig: { readonly backend: QqTtsBackend; readonly voiceId: string; readonly speechRate: number; readonly hasApiKey: boolean }
  readonly surfConfig: {
    readonly enabled: boolean
    readonly publicCommentLockedOff: true
    readonly biliPausedUntilMs: number | null
    readonly dailyTokensUsed: number
    readonly dailyTokensCap: typeof DAILY_SURF_TOKENS_CAP
  }
  readonly counts: { readonly stickersTotal: number; readonly peersTotal: number; readonly surfLogsToday: number }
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
/** Panic-silent receipt payload returned by `triggerPanicSilent`. */
export interface QqPanicSilentReceipt {
  readonly silent: true
  readonly activeDeliveryTarget: 'silent'
  readonly triggeredAtMs: number
  readonly elapsedMs: number
  readonly eventName: typeof SILENT_CHANGED_EVENT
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
  updateSticker(id: string, patch: QqStickerPatchInput): Promise<RpcResult<QqStickerRecord, 'NOT_FOUND' | 'VALIDATION_ERROR' | 'UNAUTHORIZED'>>
  deleteSticker(id: string): Promise<RpcResult<{ deletedId: string }, 'NOT_FOUND' | 'UNAUTHORIZED'>>
  listSurfAndSocialLedger(): Promise<RpcResult<{ surfItems: QqSurfItem[]; peerProfiles: QqPeerProfile[] }, 'UNAVAILABLE' | 'UNAUTHORIZED'>>
  clearSocialScope(scopeKey: string): Promise<RpcResult<{ clearedScopeKey: string; remainingPeers: number }, 'FORBIDDEN_SCOPE' | 'NOT_FOUND' | 'UNAUTHORIZED'>>
  triggerPanicSilent(): Promise<RpcResult<QqPanicSilentReceipt, 'UNAUTHORIZED'>>
}
