/**
 * `@deepseek-ai/dsh-avenlo-contracts` 公共导出入口。
 * 收口跨包共享的 SQLite DDL、后台预算常量、零明文墓碑哈希原语、服务端口与边界安全守卫。
 */
export {
  AM_BUDGET_SCHEMA_SQL,
  AM_BUDGET_TABLE_SQL,
  MEMORY_TOMBSTONES_TABLE_SQL,
  SHARED_AUX_BUDGET_WINDOW_PREFIX,
  SHARED_AUX_CALLS_WINDOW_PREFIX,
  SHARED_AUX_COMPANION_WINDOW_PREFIX,
  SHARED_AUX_DEFAULT_TOKEN_GRANT,
  SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX,
  SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT,
  SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT,
  SHARED_AUX_STUDY_WINDOW_PREFIX,
  utcDay,
} from './schema.ts'

export {
  AVENLO_STUDY_PRESET_IDS,
  DEFAULT_STUDY_PEDAGOGY_MODE,
  isAvenloCompanionCapablePreset,
  isAvenloStudyPreset,
  isStudyPedagogyMode,
  isStudyReactionOutcome,
  sanitizeStudyEventId,
  sanitizeStudySourceRef,
  scrubStudyOutboundText,
  STUDY_FIELD_LIMITS,
  STUDY_PEDAGOGY_MODES,
  STUDY_REACTION_OUTCOMES,
  type AvenloStudyPresetId,
  type ExplainStructuredReactionPayload,
  type StudyPedagogyMode,
  type StudyReactionOutcome,
  type StudyRetentionBand,
  type StudySourceRef,
} from './study.ts'

export {
  canonicalFactText,
  computeTombstoneContentHash,
  extractTombstoneShingleDigests,
  normalizeForTombstoneHash,
  shingleDigestHex,
  SPEAKER_PREFIX_RE,
  stripLeadingSpeakerPrefixes,
} from './tombstone.ts'

export {
  isAvenloCoreDbPort,
  isAvenloCoreDbReadOnlyPort,
  type AuxiliaryBudgetWindowState,
  type AvenloCoreDbPort,
  type AvenloCoreDbReadOnlyPort,
  type AvenloCoreDomain,
  type AvenloCoreDomainEvent,
  type AvenloCoreDomainListener,
  type SharedLocalEmbeddingPort,
  type SharedLocalEmbeddingResult,
} from './ports.ts'

export {
  hasBlockedWindowsDevicePrefix,
  isPlainRecord,
  isSafeRelativeStudyPath,
  sliceUtf16Safe,
} from './guards.ts'
