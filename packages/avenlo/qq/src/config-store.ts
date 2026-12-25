import { isRecord } from './qq-shared-utils.ts'
import {
  resolveSqlRunner,
  type AvenloSqlSource,
  type QqDeliveryTarget,
  type QqGroupReplyMode,
  type QqOwnerAgentMode,
  type QqTtsBackend,
  type QqVoiceReplyMode,
  type SqlRunner,
} from './types.ts'

/** KV key persisting QQ companion settings inside `companion_kv`. */
export const QQ_SETTINGS_KV_KEY = 'avenlo_qq:settings_v1' as const

/** SQLite DDL ensuring the shared `companion_kv` table exists for standalone or Host-booted runs. */
export const COMPANION_KV_DDL = `
CREATE TABLE IF NOT EXISTS companion_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);`.trim()

/** Persisted QQ companion configuration snapshot hydrated across host restarts. */
export interface PersistedQqSettings {
  readonly revision: number
  readonly wsUrl: string
  readonly botQq: string
  readonly ownerQq: string
  readonly oneBotToken: string | null
  readonly activeDeliveryTarget: QqDeliveryTarget
  readonly lastNonSilentTarget?: 'desktop_pet' | 'qq_owner_dm' | undefined
  readonly silentLatchActive: boolean
  readonly ttsBackend: QqTtsBackend
  readonly ttsVoiceId: string
  readonly ttsSpeechRate: number
  readonly ttsApiKey: string | null
  readonly doubaoAppId: string | null
  readonly surfEnabled: boolean
  readonly surfFrameCount: number
  readonly autoReplyEnabled: boolean
  readonly groupReplyMode: QqGroupReplyMode
  readonly voiceReplyMode: QqVoiceReplyMode
  readonly allowStrangerPrivate: boolean
  readonly pokeBackEnabled: boolean
  readonly biliShareToOwnerEnabled: boolean
  readonly bubbleHumanizeEnabled: boolean
  readonly proactiveReachoutEnabled: boolean
  readonly proactiveMinIntervalMinutes: number
  readonly proactiveQuietStartHour: number
  readonly proactiveQuietEndHour: number
  readonly proactiveThreshold: number
  readonly proactiveRate: number
  readonly ownerAgentMode: QqOwnerAgentMode
  readonly ownerAgentSessionId: string | null
  readonly safetyAcknowledged: boolean
  readonly onebotMode: 'managed' | 'external'
  readonly webuiUrl: string
  readonly webuiToken: string | null
  readonly mirrorBase: string
}

/** Save payload for `QqConfigStore.save()` where optional login and behavior fields default when omitted. */
export type PersistedQqSettingsInput = Omit<
  PersistedQqSettings,
  | 'lastNonSilentTarget'
  | 'surfFrameCount'
  | 'autoReplyEnabled'
  | 'groupReplyMode'
  | 'voiceReplyMode'
  | 'allowStrangerPrivate'
  | 'pokeBackEnabled'
  | 'biliShareToOwnerEnabled'
  | 'bubbleHumanizeEnabled'
  | 'proactiveReachoutEnabled'
  | 'proactiveMinIntervalMinutes'
  | 'proactiveQuietStartHour'
  | 'proactiveQuietEndHour'
  | 'proactiveThreshold'
  | 'proactiveRate'
  | 'ownerAgentMode'
  | 'ownerAgentSessionId'
  | 'safetyAcknowledged'
  | 'onebotMode'
  | 'webuiUrl'
  | 'webuiToken'
  | 'mirrorBase'
> & Partial<Pick<
  PersistedQqSettings,
  | 'lastNonSilentTarget'
  | 'surfFrameCount'
  | 'autoReplyEnabled'
  | 'groupReplyMode'
  | 'voiceReplyMode'
  | 'allowStrangerPrivate'
  | 'pokeBackEnabled'
  | 'biliShareToOwnerEnabled'
  | 'bubbleHumanizeEnabled'
  | 'proactiveReachoutEnabled'
  | 'proactiveMinIntervalMinutes'
  | 'proactiveQuietStartHour'
  | 'proactiveQuietEndHour'
  | 'proactiveThreshold'
  | 'proactiveRate'
  | 'ownerAgentMode'
  | 'ownerAgentSessionId'
  | 'safetyAcknowledged'
  | 'onebotMode'
  | 'webuiUrl'
  | 'webuiToken'
  | 'mirrorBase'
>>

const VALID_TARGETS: ReadonlySet<QqDeliveryTarget> = new Set(['desktop_pet', 'qq_owner_dm', 'silent'])
const VALID_BACKENDS: ReadonlySet<QqTtsBackend> = new Set(['edge-whale', 'breeze', 'bailian', 'doubao-seed-2'])
/** Valid `QqGroupReplyMode` literals shared across config persistence and settings validation. */
export const VALID_GROUP_REPLY_MODES: ReadonlySet<QqGroupReplyMode> = new Set(['mention', 'smart', 'all'])
/** Valid `QqVoiceReplyMode` literals shared across config persistence and settings validation. */
export const VALID_VOICE_REPLY_MODES: ReadonlySet<QqVoiceReplyMode> = new Set(['text_only', 'rare', 'balanced', 'frequent', 'voice_first'])
/** Valid `QqOwnerAgentMode` literals shared across config persistence and settings validation. */
export const VALID_OWNER_AGENT_MODES: ReadonlySet<QqOwnerAgentMode> = new Set(['off', 'explicit', 'auto'])

function normalizeOwnerAgentSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128 || trimmed.startsWith('avenlo-skydive-') || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return null
  }
  return trimmed
}

function asOptionalNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parsePersistedQqSettings(rawJson: string): PersistedQqSettings | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  if (!isRecord(parsed)) return null
  const revision = typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 1
    ? parsed.revision
    : 1
  const wsUrl = typeof parsed.wsUrl === 'string' ? parsed.wsUrl : 'ws://127.0.0.1:3001'
  const botQq = typeof parsed.botQq === 'string' ? parsed.botQq : ''
  const ownerQq = typeof parsed.ownerQq === 'string' ? parsed.ownerQq : ''
  const oneBotToken = asOptionalNullableString(parsed.oneBotToken)
  const silentLatchActive = typeof parsed.silentLatchActive === 'boolean' ? parsed.silentLatchActive : false
  const rawTarget = parsed.activeDeliveryTarget
  const activeDeliveryTarget: QqDeliveryTarget = typeof rawTarget === 'string' && VALID_TARGETS.has(rawTarget as QqDeliveryTarget)
    ? (rawTarget as QqDeliveryTarget)
    : (silentLatchActive ? 'silent' : 'desktop_pet')
  const rawBackend = parsed.ttsBackend
  const ttsBackend: QqTtsBackend = typeof rawBackend === 'string' && VALID_BACKENDS.has(rawBackend as QqTtsBackend)
    ? (rawBackend as QqTtsBackend)
    : 'edge-whale'
  const ttsVoiceId = typeof parsed.ttsVoiceId === 'string' && parsed.ttsVoiceId.trim()
    ? parsed.ttsVoiceId.trim()
    : 'zh-CN-XiaoyiNeural'
  const rawRate = parsed.ttsSpeechRate
  const ttsSpeechRate = typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate >= 0.75 && rawRate <= 1.5
    ? rawRate
    : 1.15
  const ttsApiKey = asOptionalNullableString(parsed.ttsApiKey)
  const doubaoAppId = asOptionalNullableString(parsed.doubaoAppId)
  const surfEnabled = typeof parsed.surfEnabled === 'boolean' ? parsed.surfEnabled : false
  const rawFrameCount = parsed.surfFrameCount
  const surfFrameCount = typeof rawFrameCount === 'number' && Number.isInteger(rawFrameCount) && rawFrameCount >= 0 && rawFrameCount <= 8
    ? rawFrameCount
    : 4
  const autoReplyEnabled = typeof parsed.autoReplyEnabled === 'boolean' ? parsed.autoReplyEnabled : true
  const rawGroupMode = parsed.groupReplyMode
  const groupReplyMode: QqGroupReplyMode = typeof rawGroupMode === 'string' && VALID_GROUP_REPLY_MODES.has(rawGroupMode as QqGroupReplyMode)
    ? (rawGroupMode as QqGroupReplyMode)
    : 'smart'
  const rawVoiceMode = parsed.voiceReplyMode
  const voiceReplyMode: QqVoiceReplyMode = typeof rawVoiceMode === 'string' && VALID_VOICE_REPLY_MODES.has(rawVoiceMode as QqVoiceReplyMode)
    ? (rawVoiceMode as QqVoiceReplyMode)
    : 'balanced'
  const allowStrangerPrivate = typeof parsed.allowStrangerPrivate === 'boolean' ? parsed.allowStrangerPrivate : true
  const pokeBackEnabled = typeof parsed.pokeBackEnabled === 'boolean' ? parsed.pokeBackEnabled : true
  const biliShareToOwnerEnabled = typeof parsed.biliShareToOwnerEnabled === 'boolean' ? parsed.biliShareToOwnerEnabled : true
  const bubbleHumanizeEnabled = typeof parsed.bubbleHumanizeEnabled === 'boolean' ? parsed.bubbleHumanizeEnabled : true
  const proactiveReachoutEnabled = typeof parsed.proactiveReachoutEnabled === 'boolean'
    ? parsed.proactiveReachoutEnabled
    : false
  const rawMinInterval = parsed.proactiveMinIntervalMinutes
  const proactiveMinIntervalMinutes = typeof rawMinInterval === 'number'
    && Number.isInteger(rawMinInterval) && rawMinInterval >= 15 && rawMinInterval <= 720
    ? rawMinInterval
    : 90
  const rawQuietStart = parsed.proactiveQuietStartHour
  const proactiveQuietStartHour = typeof rawQuietStart === 'number'
    && Number.isInteger(rawQuietStart) && rawQuietStart >= 0 && rawQuietStart <= 23
    ? rawQuietStart
    : 23
  const rawQuietEnd = parsed.proactiveQuietEndHour
  const proactiveQuietEndHour = typeof rawQuietEnd === 'number'
    && Number.isInteger(rawQuietEnd) && rawQuietEnd >= 0 && rawQuietEnd <= 23
    ? rawQuietEnd
    : 8
  const rawThreshold = parsed.proactiveThreshold
  const proactiveThreshold = typeof rawThreshold === 'number'
    && Number.isInteger(rawThreshold) && rawThreshold >= 50 && rawThreshold <= 99
    ? rawThreshold
    : 85
  const rawProactiveRate = parsed.proactiveRate
  const proactiveRate = typeof rawProactiveRate === 'number'
    && Number.isFinite(rawProactiveRate) && rawProactiveRate >= 0.2 && rawProactiveRate <= 2.5
    ? rawProactiveRate
    : 0.75
  const rawOwnerAgentMode = parsed.ownerAgentMode
  const ownerAgentMode: QqOwnerAgentMode = typeof rawOwnerAgentMode === 'string' && VALID_OWNER_AGENT_MODES.has(rawOwnerAgentMode as QqOwnerAgentMode)
    ? (rawOwnerAgentMode as QqOwnerAgentMode)
    : 'off'
  const ownerAgentSessionId = normalizeOwnerAgentSessionId(parsed.ownerAgentSessionId)
  const rawLastNonSilent = parsed.lastNonSilentTarget
  const lastNonSilentTarget: 'desktop_pet' | 'qq_owner_dm' | undefined = rawLastNonSilent === 'desktop_pet' || rawLastNonSilent === 'qq_owner_dm'
    ? rawLastNonSilent
    : undefined
  const safetyAcknowledged = typeof parsed.safetyAcknowledged === 'boolean' ? parsed.safetyAcknowledged : false
  const onebotMode: 'managed' | 'external' = parsed.onebotMode === 'external' ? 'external' : 'managed'
  const webuiUrl = typeof parsed.webuiUrl === 'string' ? parsed.webuiUrl : ''
  const webuiToken = asOptionalNullableString(parsed.webuiToken)
  const mirrorBase = typeof parsed.mirrorBase === 'string' ? parsed.mirrorBase : ''

  return {
    revision,
    wsUrl,
    botQq,
    ownerQq,
    oneBotToken,
    activeDeliveryTarget,
    ...(lastNonSilentTarget !== undefined ? { lastNonSilentTarget } : {}),
    silentLatchActive,
    ttsBackend,
    ttsVoiceId,
    ttsSpeechRate,
    ttsApiKey,
    doubaoAppId,
    surfEnabled,
    surfFrameCount,
    autoReplyEnabled,
    groupReplyMode,
    voiceReplyMode,
    allowStrangerPrivate,
    pokeBackEnabled,
    biliShareToOwnerEnabled,
    bubbleHumanizeEnabled,
    proactiveReachoutEnabled,
    proactiveMinIntervalMinutes,
    proactiveQuietStartHour,
    proactiveQuietEndHour,
    proactiveThreshold,
    proactiveRate,
    ownerAgentMode,
    ownerAgentSessionId,
    safetyAcknowledged,
    onebotMode,
    webuiUrl,
    webuiToken,
    mirrorBase,
  }
}

/** Persistent SQLite KV store backing QQ gateway, voice, surf, and silence-latch settings. */
export class QqConfigStore {
  readonly #sql: SqlRunner

  /** Create a QQ settings store on `source` and ensure `companion_kv` exists.
   * @param source - Host `AvenloCoreDbPort` or standalone `SqlDatabaseLike`.
   */
  constructor(source: AvenloSqlSource) {
    this.#sql = resolveSqlRunner(source)
    this.#sql.execDdl(COMPANION_KV_DDL)
  }

  /** Load persisted `avenlo_qq:settings_v1` JSON from `companion_kv`.
   * @returns Validated settings snapshot or `null` when absent or corrupt.
   */
  load(): PersistedQqSettings | null {
    return this.#sql.read((prepare) => {
      const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(QQ_SETTINGS_KV_KEY)
      if (!row || typeof row.value_json !== 'string') return null
      return parsePersistedQqSettings(row.value_json)
    }, null)
  }

  /** Upsert the full QQ settings snapshot into `companion_kv` atomically.
   * @param settings - Current validated settings state to persist.
   * @param nowMs - Persistence timestamp in milliseconds.
   */
  save(settings: PersistedQqSettingsInput, nowMs = Date.now()): void {
    const payload = JSON.stringify({
      revision: Math.max(1, Math.trunc(settings.revision)),
      wsUrl: settings.wsUrl,
      botQq: settings.botQq,
      ownerQq: settings.ownerQq,
      oneBotToken: settings.oneBotToken,
      activeDeliveryTarget: settings.activeDeliveryTarget,
      ...(settings.lastNonSilentTarget !== undefined ? { lastNonSilentTarget: settings.lastNonSilentTarget } : {}),
      silentLatchActive: settings.silentLatchActive,
      ttsBackend: settings.ttsBackend,
      ttsVoiceId: settings.ttsVoiceId,
      ttsSpeechRate: settings.ttsSpeechRate,
      ttsApiKey: settings.ttsApiKey,
      doubaoAppId: settings.doubaoAppId,
      surfEnabled: settings.surfEnabled,
      surfFrameCount: typeof settings.surfFrameCount === 'number'
        && Number.isInteger(settings.surfFrameCount)
        && settings.surfFrameCount >= 0
        && settings.surfFrameCount <= 8
        ? settings.surfFrameCount
        : 4,
      autoReplyEnabled: settings.autoReplyEnabled ?? true,
      groupReplyMode: settings.groupReplyMode ?? 'smart',
      voiceReplyMode: settings.voiceReplyMode !== undefined && VALID_VOICE_REPLY_MODES.has(settings.voiceReplyMode)
        ? settings.voiceReplyMode
        : 'balanced',
      allowStrangerPrivate: settings.allowStrangerPrivate ?? true,
      pokeBackEnabled: settings.pokeBackEnabled ?? true,
      biliShareToOwnerEnabled: settings.biliShareToOwnerEnabled ?? true,
      bubbleHumanizeEnabled: settings.bubbleHumanizeEnabled ?? true,
      proactiveReachoutEnabled: settings.proactiveReachoutEnabled ?? false,
      proactiveMinIntervalMinutes: typeof settings.proactiveMinIntervalMinutes === 'number'
        && Number.isInteger(settings.proactiveMinIntervalMinutes)
        && settings.proactiveMinIntervalMinutes >= 15 && settings.proactiveMinIntervalMinutes <= 720
        ? settings.proactiveMinIntervalMinutes
        : 90,
      proactiveQuietStartHour: typeof settings.proactiveQuietStartHour === 'number'
        && Number.isInteger(settings.proactiveQuietStartHour)
        && settings.proactiveQuietStartHour >= 0 && settings.proactiveQuietStartHour <= 23
        ? settings.proactiveQuietStartHour
        : 23,
      proactiveQuietEndHour: typeof settings.proactiveQuietEndHour === 'number'
        && Number.isInteger(settings.proactiveQuietEndHour)
        && settings.proactiveQuietEndHour >= 0 && settings.proactiveQuietEndHour <= 23
        ? settings.proactiveQuietEndHour
        : 8,
      proactiveThreshold: typeof settings.proactiveThreshold === 'number'
        && Number.isInteger(settings.proactiveThreshold)
        && settings.proactiveThreshold >= 50 && settings.proactiveThreshold <= 99
        ? settings.proactiveThreshold
        : 85,
      proactiveRate: typeof settings.proactiveRate === 'number'
        && Number.isFinite(settings.proactiveRate)
        && settings.proactiveRate >= 0.2 && settings.proactiveRate <= 2.5
        ? settings.proactiveRate
        : 0.75,
      ownerAgentMode: settings.ownerAgentMode !== undefined && VALID_OWNER_AGENT_MODES.has(settings.ownerAgentMode)
        ? settings.ownerAgentMode
        : 'off',
      ownerAgentSessionId: normalizeOwnerAgentSessionId(settings.ownerAgentSessionId),
      safetyAcknowledged: settings.safetyAcknowledged ?? false,
      onebotMode: settings.onebotMode === 'external' ? 'external' : 'managed',
      webuiUrl: settings.webuiUrl ?? '',
      webuiToken: settings.webuiToken ?? null,
      mirrorBase: settings.mirrorBase ?? '',
    })
    this.#sql.writeTx((prepare) => {
      prepare(
        `INSERT INTO companion_kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(QQ_SETTINGS_KV_KEY, payload, nowMs)
    }, 'qq_config')
  }
}
