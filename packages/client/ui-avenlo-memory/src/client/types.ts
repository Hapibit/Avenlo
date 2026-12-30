/** JSON-compatible data and callbacks owned by the memory entry. */
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type { ObservableSnapshot, SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFormActions } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConflictArbitrationAction, MemoryDomain, MemoryId, MemoryKind, MemoryOverview, MemoryCategory, MemoryScope, MemoryRecord, MemoryOwnerCommand, MemoryOwnerPlan, MemoryOwnerResult, MemoryLedgerReport, MemoryHealthReport, MemoryDreamHygieneResult, ResolveConflictResult } from '@deepseek-ai/dsh-avenlo-memory/types'
import type {
  CompanionHeroLatestDiary, CompanionLifeSchedulerReason, CompanionLifeSchedulerStatus, CompanionPetAction,
  CompanionSnapshot, CompanionStyle, CompanionUserRhythmSummary, GrowthEvolutionResult, GrowthEvolutionScope,
  GrowthId, GrowthNodeLayer, GrowthStreamKind, GrowthTrait, GrowthUpdate, PersonaBaseline, PersonaRecord, PersonaUpdate,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MemoryPreference, MemoryPreferenceUpdate } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { DayPlan, LifeCommand, LifeHistoryTarget, BodyUpdate, BodyAction, CompanionGenerationKind, CompanionLifestyleView, CompanionAmbientNow } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { CompanionConsolidateResult, CompanionProactiveBudget, CompanionVibePreset } from './CompanionCapsule.tsx'
import type { MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import type { MemoryEmbeddingMode, MemoryEmbeddingSettingsState } from './embedding-settings.ts'
import type { GrowthAutoEvolutionMeta, PersonaRecordWithGrowthMeta } from './growth-evolution-helpers.ts'
import type { ImportedMemoryCandidate } from './memory-export.ts'

export type {
  CompanionHeroLatestDiary,
  CompanionLifeSchedulerReason,
  CompanionLifeSchedulerStatus,
  CompanionUserRhythmSummary,
  CompanionVibePreset,
  GrowthAutoEvolutionMeta,
  PersonaRecordWithGrowthMeta,
}

/** Directed node inside a PersonaTree view (`trait` -> `pattern` -> `evidence`). */
export interface PersonaTreeNode {
  readonly trait: GrowthTrait
  readonly layer: GrowthNodeLayer
  readonly stream: GrowthStreamKind
  readonly children: readonly PersonaTreeNode[]
}

/** 3-layer PersonaTree + DualMem subjective insight stream read-only projection. */
export interface PersonaTreeView {
  readonly roots: readonly PersonaTreeNode[]
  readonly traits: readonly GrowthTrait[]
  readonly patterns: readonly GrowthTrait[]
  readonly evidences: readonly GrowthTrait[]
  readonly subjectiveInsights: readonly GrowthTrait[]
  readonly needsReviewCount: number
  readonly demotedCount: number
}

/** Extended tactile and emotional pet actions echoed into the companion 10-minute memory buffer. */
export type CompanionExtendedPetAction =
  | CompanionPetAction
  | 'drink'
  | 'poke'
  | 'tickle'
  | 'soothe'
  | 'tail-slap'
  | 'sulking'

/** Transient 10-minute pet interaction afterglow displayed in the life hero dashboard. */
export interface CompanionRecentPetMoment {
  readonly kind: CompanionExtendedPetAction
  readonly at: number
  readonly expiresAt: number
  readonly summary: string
}

/** Deterministic 0-Token 5-stage companion relationship progression identifiers. */
export type CompanionRelationshipStageId = 'acquaintance' | 'warming' | 'partner' | 'tacit' | 'soulmate'

/** Shared relationship milestone item rendered in the hero strip and lifestyle timeline. */
export interface CompanionRelationshipMilestone {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly achieved: boolean
  readonly achievedAt?: number | undefined
}

/** Companion relationship stage, progress, and shared milestones summary. */
export interface CompanionRelationshipSummary {
  readonly stageId: CompanionRelationshipStageId
  readonly stageLabel: string
  readonly toneHint: string
  readonly score: number
  readonly progressPercent: number
  readonly nextStageLabel?: string | undefined
  readonly companionDays: number
  readonly promisesKept: number
  readonly milestones: readonly CompanionRelationshipMilestone[]
}

/** First-screen read-only snapshot returned by `avenloCompanion.getLifeHeroSnapshot`. */
/** User-preferred companion teaching & explanation style. */
export type CompanionTeachingStyle = 'balanced' | 'analogy-first' | 'hands-on-lab' | 'concise-direct'

/** Persisted co-learning highlight recorded from exploration labs. */
export interface CompanionLearningHighlight {
  readonly topic: string
  readonly title?: string | undefined
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly at: number
  readonly sessionId?: string | undefined
  readonly graphFilePath?: string | undefined
  readonly sourceDoc?: { readonly path: string; readonly page?: number | undefined } | undefined
}

/** Approved idle media returned by the owner's optional pet service. */
export interface CompanionClip { readonly dataBase64: string; readonly padded: boolean }

/** Consolidated companion hero status snapshot rendered across header capsule and life cards. */
export interface CompanionLifeHeroSnapshot {
  readonly name: string
  readonly silent: boolean
  readonly moodLabel: string
  readonly bodyEnabled?: boolean | undefined
  readonly moodEnabled?: boolean | undefined
  readonly vitals: {
    readonly hunger: number
    readonly thirst: number
    readonly sleepiness: number
    readonly label: string
  }
  readonly ambientNow: CompanionAmbientNow
  readonly recentPetMoment?: CompanionRecentPetMoment | undefined
  readonly relationship: CompanionRelationshipSummary
  readonly autoScheduleEnabled: boolean
  readonly diaryHour: number
  readonly vibePreset: CompanionVibePreset
  readonly teachingStyle?: CompanionTeachingStyle | undefined
  readonly recentLearningHighlights?: readonly CompanionLearningHighlight[] | undefined
  readonly latestDiary?: CompanionHeroLatestDiary | undefined
  readonly diaryCount?: number | undefined
  readonly lifeSchedulerStatus?: CompanionLifeSchedulerStatus | undefined
}

/** Non-sensitive 7-day memory digest item surfaced under "3 things on their mind". */
export interface CompanionPetDigestItem {
  readonly id: string
  readonly kind: 'habit' | 'topic' | 'promise'
  readonly category: MemoryCategory | 'cue'
  readonly text: string
  readonly summary: string
  readonly updatedAt: string
}

/** Origin source of a unified daily briefing item across todos, companion promises, and memory promises. */
export type CompanionDailyBriefingSource = 'pet-todo' | 'companion-promise' | 'memory-promise'

/** Contextual trigger cue classifying urgency in the daily briefing card. */
export type CompanionDailyBriefingCue = 'overdue' | 'due-soon' | 'time-window' | 'return-greeting' | 'idle-gentle'

/** Deduplicated cross-source item rendered inside the companion home Today's Briefing card. */
export interface CompanionDailyBriefingItem {
  readonly id: string
  readonly source: CompanionDailyBriefingSource
  readonly text: string
  readonly dueAt?: number | undefined
  readonly targetDate?: string | undefined
  readonly triggerCue: CompanionDailyBriefingCue
  readonly priority: number
  readonly rawId?: string | undefined
  readonly updatedAt?: number | undefined
}

/** Due learning-memory item returned for the active-recall self-test queue. */
export interface MemoryDueStudyReviewItem {
  readonly record: MemoryRecord
  readonly urgency: number
}

/** Pending organized memory suggestions awaiting owner confirmation or dismissal. */
export interface MemoryPendingSuggestionsSummary {
  readonly count: number
  readonly previews: readonly { readonly id: string; readonly text: string }[]
}

/** Partial update accepted by proactive chat, voice playback, and hotkey controls. */
export interface CompanionProactiveBudgetPatch {
  readonly enabled?: boolean | undefined
  readonly vibePreset?: CompanionVibePreset | undefined
  readonly ambientSightEnabled?: boolean | undefined
  readonly voiceEnabled?: boolean | undefined
  readonly voiceHotkey?: string | undefined
  readonly dailyMaxTurns?: number | undefined
  readonly dailyMaxTokens?: number | undefined
}

/** One read of the two original Host owners; no browser memory database. */
export interface MemoryPageView extends MemoryOverview {
  embeddingMode?: MemoryEmbeddingMode
  bailianAuthorized?: boolean
  remoteAuthorized?: boolean
  persona?: PersonaRecord
  current?: CompanionSnapshot
  /** Partial read: the persona owner succeeded while the memory owner failed. */
  memoryError?: string
}
/** The global companion read does not need an Agent or a Session. */
export type CompanionPageView = { persona: PersonaRecord; current: CompanionSnapshot }
/** Source stream tag carried by live invalidation callbacks so listeners skip unrelated streams. */
export type MemoryChangeScope = 'memory' | 'companion'
/** Invalidates an open view on a Host revision until the owning signal aborts. */
export type MemoryChangeSubscription = (refresh: (scope?: MemoryChangeScope) => void, signal: AbortSignal) => void
/** 可供模拟生活自主调度选择和绑定的根会话选项。 */
export interface CompanionRootSessionOption {
  readonly id: string
  readonly label: string
  readonly live?: boolean | undefined
}
/** Sub-tab identifier inside the companion lifestyle panel. */
export type CompanionLifestyleTab = 'body' | 'life' | 'schedule' | 'qq'
/** Tokenized tab navigation request forwarded from Hero quick actions into CompanionLifestyle. */
export interface CompanionLifestyleTabRequest {
  readonly tab: CompanionLifestyleTab
  readonly token: number
}
/** Sub-section identifier inside CompanionSettings (`identity` / `expression` / `growth`). */
export type CompanionSettingsSection = 'identity' | 'expression' | 'growth'
/** Tokenized section navigation request forwarded from Evolution Hub into CompanionSettings. */
export interface CompanionSettingsSectionRequest {
  readonly section: CompanionSettingsSection
  readonly token: number
}
/** Authenticated human settings actions; these are not model tools. */
export interface CompanionBodyActionOutcome {
  readonly action: BodyAction
  readonly moodLabelBefore: string
  readonly moodLabelAfter: string
  readonly deltas: readonly { readonly key: string; readonly label: string; readonly delta: number }[]
  readonly intimacyDelta: number
  readonly saturated: boolean
  readonly reactionLine: string
}

/** Authenticated human settings actions; these are not model tools. */
export interface CompanionHumanActions {
  /** Read the enabled primary pet's approved idle clip for the owner overview only. */
  readCompanionClip?: (signal: AbortSignal) => Promise<CompanionClip | undefined>
  readDayPlan?: (date: string, signal: AbortSignal) => Promise<DayPlan | null>
  applyLife?: (command: LifeCommand, signal: AbortSignal) => Promise<void>
  configureAutoSchedule?: (
    enabled: boolean,
    sessionId: string | null,
    signal: AbortSignal,
  ) => Promise<{ autoScheduleEnabled: boolean; autoScheduleSessionId: string | null }>
  listRootSessions?: () => readonly CompanionRootSessionOption[]
  removeLifeHistory?: (target: LifeHistoryTarget, signal: AbortSignal) => Promise<void>
  updateBody?: (update: BodyUpdate, signal: AbortSignal) => Promise<void>
  actBody?: (action: BodyAction, day: string, signal: AbortSignal) => Promise<CompanionBodyActionOutcome | void>
  generate?: (sessionId: SessionId, kind: CompanionGenerationKind, date: string, signal: AbortSignal) => Promise<void>
  generateSilently?: (kind: CompanionGenerationKind, date: string, signal: AbortSignal) => Promise<void>
  tryStyle?: (sessionId: SessionId, signal: AbortSignal) => Promise<string>
  evolveGrowth?: (sessionId: SessionId, signal: AbortSignal, scope?: GrowthEvolutionScope) => Promise<GrowthEvolutionResult>
  evolveGrowthGlobal?: (signal: AbortSignal) => Promise<GrowthEvolutionResult>
  setGrowthAutoEvolution?: (enabled: boolean, everyTurns: number, signal: AbortSignal) => Promise<void>
  clearGrowth?: (signal: AbortSignal) => Promise<{ removed: number }>
  personaBaseline?: (signal: AbortSignal) => Promise<PersonaBaseline | null>
  savePersonaBaseline?: (signal: AbortSignal) => Promise<void>
  restorePersonaBaseline?: (signal: AbortSignal) => Promise<{ persona: PersonaRecord }>
  setSilent?: (silent: boolean, signal: AbortSignal) => Promise<void>
  setVibePreset?: (preset: CompanionVibePreset, signal: AbortSignal) => Promise<void>
  setTeachingStyle?: (style: CompanionTeachingStyle, signal: AbortSignal) => Promise<void>
  /** Prefill a short follow-up draft into the target root session composer without auto-sending. */
  prefillSessionDraft?: (sessionId: SessionId, text: string) => boolean | Promise<boolean>
  getLifeHeroSnapshot?: (signal: AbortSignal, sessionId?: string) => Promise<CompanionLifeHeroSnapshot>
  getProactiveBudget?: (signal: AbortSignal, sessionId?: string) => Promise<Partial<CompanionProactiveBudget>>
  setProactiveBudget?: (patch: CompanionProactiveBudgetPatch, signal: AbortSignal) => Promise<Partial<CompanionProactiveBudget> | void>
  setAmbientSight?: (
    enabled: boolean,
    signal: AbortSignal,
  ) => Promise<{ readonly ambientEnabled?: boolean | undefined; readonly ambientPaused?: boolean | undefined } | void>
  consolidateNow?: (
    sessionId: SessionId,
    trigger: 'manual' | 'compaction',
    signal: AbortSignal,
  ) => Promise<CompanionConsolidateResult>
  getCueStatus?: (sessionId: string | undefined, signal: AbortSignal) => Promise<MemoryDigestCueInfo>
  getPetDigest?: (signal: AbortSignal, sessionId?: string) => Promise<readonly CompanionPetDigestItem[]>
  getDailyBriefing?: (signal: AbortSignal, sessionId?: string) => Promise<readonly CompanionDailyBriefingItem[]>
  ambientOverview?: (signal: AbortSignal) => Promise<CompanionAmbientNow>
  watchAmbient?: (signal: AbortSignal) => AsyncIterable<CompanionAmbientNow>
  qqRemote?: import('./contract/qq-contract.ts').QqCompanionUiRemote | undefined
  qqPane?: import('./contract/qq-contract.ts').QqCompanionPaneComponent | undefined
  savePersona: (update: PersonaUpdate, expected: Pick<PersonaRecord, 'name' | 'description' | 'style'>, signal: AbortSignal) => Promise<PersonaRecord>
  setGrowthEnabled: (enabled: boolean, signal: AbortSignal) => Promise<void>
  addGrowth: (text: string, signal: AbortSignal) => Promise<{ id: GrowthId; retained: boolean; evicted: GrowthId[] }>
  editGrowth: (id: GrowthId, update: Omit<GrowthUpdate, 'source'>, signal: AbortSignal) => Promise<PersonaRecord>
  removeGrowth: (id: GrowthId, signal: AbortSignal) => Promise<PersonaRecord>
  getPersonaTree?: (signal: AbortSignal) => Promise<PersonaTreeView>
  resolveGrowthReview?: (
    id: GrowthId,
    action: 'confirm' | 'remove',
    signal: AbortSignal,
  ) => Promise<{ persona: PersonaRecord; tree: PersonaTreeView }>
  getUserRhythmSummary?: (signal: AbortSignal) => Promise<CompanionUserRhythmSummary>
  clearUserRhythm?: (signal: AbortSignal) => Promise<{ cleared: boolean; removedDays: number }>
}
/** Optional settings action surface passed into {@link CompanionSettings}. */
export type CompanionSettingsActions = Partial<CompanionHumanActions> & {
  getPersonaTree?: ((signal: AbortSignal) => Promise<PersonaTreeView>) | undefined
  resolveGrowthReview?: ((id: GrowthId, action: 'confirm' | 'remove', signal: AbortSignal) => Promise<unknown>) | undefined
  getUserRhythmSummary?: ((signal: AbortSignal) => Promise<CompanionUserRhythmSummary>) | undefined
  clearUserRhythm?: ((signal: AbortSignal) => Promise<unknown>) | undefined
  setGrowthAutoEvolution?: ((enabled: boolean, everyTurns: number, signal: AbortSignal) => Promise<void>) | undefined
  evolveGrowthGlobal?: ((signal: AbortSignal) => Promise<GrowthEvolutionResult>) | undefined
}
/** The committed persona fields an editor draft is based on; used for its own CAS check. */
export type CompanionPersonaBase = Pick<PersonaRecord, 'name' | 'description' | 'style'>
/** Name and description draft; it never carries or rewrites the style draft. */
export interface CompanionIdentityDraft {
  expected: CompanionPersonaBase
  value: Pick<PersonaRecord, 'name' | 'description'>
}
/** Expression draft; the word list stays raw until this card is saved. */
export interface CompanionStyleDraft {
  expected: CompanionPersonaBase
  value: CompanionStyle
  words: string
}
/** Only unsubmitted editor input survives a tab or loading transition; each card owns its own draft. */
export interface CompanionEditDrafts {
  identity: CompanionIdentityDraft | null
  style: CompanionStyleDraft | null
  trait: string
  traitEdit: { id: GrowthId; text: string } | null
}
/** Only committed Host outcomes drive feedback; the resource remains the displayed truth. */
export type EntryActionResult = { cancelled?: boolean; state?: 'active' | 'draft'; feedbackKey?: import('./locales.ts').MemoryKey }
/** Semantic intent for editing an existing memory record (`change` keeps history, `correct` fixes a mistake). */
export type MemoryCorrectionEvolutionIntent = 'change' | 'correct'

/** 本会话入口持有的未提交更正；基线用于检测当前记录变化，不写入Host。 */
export interface MemoryEditDraft {
  text: string
  expiry: string
  baseText: string
  baseExpiry: string
  evolutionIntent?: MemoryCorrectionEvolutionIntent | undefined
}
/** Read-only structured escalation item surfaced from Host `AttentionGate`. */
export interface CompanionAttentionEscalation {
  readonly id: string
  readonly sessionId: string | null
  readonly kind: string
  readonly title: string
  readonly detail?: string | undefined
  readonly severity: 'info' | 'warning' | 'critical'
  readonly createdAt: number
  readonly updatedAt: number
  readonly occurrences: number
  readonly suspended: boolean
}

/** Local Markdown card edit diff item mirrored from Host `scanLocalCardEdits`. */
export interface MemoryLocalCardDiff {
  readonly id: MemoryId
  readonly cardPath: string
  readonly kind: 'modified' | 'deleted'
  readonly oldText: string
  readonly newText?: string
  readonly blockedReason?: string
}

/** Local Markdown card scan report returned by Host `scanLocalCardEdits`. */
export interface MemoryLocalCardScanReport {
  readonly scannedFiles: number
  readonly diffs: readonly MemoryLocalCardDiff[]
  readonly bulkDeleteTripped: boolean
  readonly deletedRatio: number
  readonly readOnlyExport?: boolean | undefined
}

/** Browser-safe representation of a Chrono-Engram prospective trigger item. */
export interface ProspectiveTriggerItem {
  readonly id: string
  readonly triggerType: 'topic_mention' | 'workspace_enter' | 'app_context' | 'time_window' | 'before_action'
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence: 'once' | 'recurring' | 'until_resolved'
  readonly status: 'armed' | 'fired' | 'resolved' | 'snoozed'
  readonly workspaceId?: string | undefined
  readonly snoozeUntil?: string | undefined
  readonly fireCount: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** Payload for registering a new prospective reminder trigger from UI. */
export interface CreateProspectiveTriggerPayload {
  readonly triggerType: 'topic_mention' | 'workspace_enter' | 'app_context' | 'time_window' | 'before_action'
  readonly condition: string
  readonly actionPrompt: string
  readonly cadence?: 'once' | 'recurring' | 'until_resolved'
}

/** Owner-scoped backup import payload forwarded to Host `importOwnerMemory`. */
export interface MemoryOwnerBackupImportPayload {
  readonly text: string
  readonly category: MemoryCategory
  readonly scope?: MemoryScope | undefined
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly pinned?: boolean | undefined
  readonly expiresAt?: string | undefined
}

/** The selected Session supplies question routing; writes stay in the Host. */
export interface MemoryEntryInjected {
  subscribeChanges?: MemoryChangeSubscription
  listEscalations?: (sessionId: string | undefined, signal: AbortSignal) => Promise<readonly CompanionAttentionEscalation[]>
  acknowledgeEscalation?: (id: string, signal: AbortSignal) => Promise<boolean>
  setPreference?: (id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal) => Promise<void>
  companionActions?: Partial<CompanionHumanActions>
  todoActions?: PersonalTodoActions
  sessionId: SessionId
  review: (ids: MemoryId[], signal: AbortSignal) => Promise<EntryActionResult>
  remember: (text: string, category: MemoryCategory, scope: MemoryScope['kind'] | undefined, expiresAt: string | undefined, signal: AbortSignal) => Promise<EntryActionResult>
  importBackupItem?: (item: ImportedMemoryCandidate, scopeKind: MemoryScope['kind'], signal: AbortSignal) => Promise<EntryActionResult>
  correct: (id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal) => Promise<EntryActionResult>
  correctWithIntent?: (
    id: MemoryId,
    text: string,
    expiresAt: string | undefined,
    evolutionIntent: MemoryCorrectionEvolutionIntent,
    signal: AbortSignal,
  ) => Promise<EntryActionResult>
  unmuteForSession?: (id: MemoryId, signal: AbortSignal) => Promise<void>
  forget: (ids: MemoryId[], signal: AbortSignal) => Promise<EntryActionResult>
  changeScope: (id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal, record?: MemoryRecord) => Promise<EntryActionResult>
  undo: (id: string, signal: AbortSignal) => Promise<EntryActionResult>
  promoteToGlobal?: (id: MemoryId, signal: AbortSignal) => Promise<EntryActionResult>
  reverifyRecord?: (id: MemoryId, signal: AbortSignal) => Promise<EntryActionResult>
  listDueStudyReviews?: (signal: AbortSignal, limit?: number) => Promise<readonly MemoryDueStudyReviewItem[]>
  recordStudyReview?: (id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal) => Promise<{ promotedToMastered?: boolean }>
  listPendingSuggestions?: (sessionId: SessionId, signal: AbortSignal) => Promise<MemoryPendingSuggestionsSummary>
  settlePendingSuggestions?: (
    sessionId: SessionId,
    signal: AbortSignal,
  ) => Promise<{ readonly committed: number; readonly drafts: number; readonly abstained: number }>
  dismissPendingSuggestions?: (sessionId: SessionId, signal: AbortSignal) => Promise<{ readonly dismissed: number }>
  rollbackCausalClosure?: (targetId: string, signal: AbortSignal) => Promise<EntryActionResult>
  inspectHealth?: (signal: AbortSignal) => Promise<MemoryHealthReport>
  runDreamHygiene?: (signal: AbortSignal) => Promise<MemoryDreamHygieneResult>
  scanLocalCardEdits?: (signal: AbortSignal) => Promise<MemoryLocalCardScanReport>
  commitLocalCardEdits?: (
    diffs: readonly MemoryLocalCardDiff[],
    signal: AbortSignal,
  ) => Promise<{ updated: number; deleted: number; skipped: number }>
  setGrowthEnabled?: (enabled: boolean, signal: AbortSignal) => Promise<EntryActionResult>
  setCautious: (enabled: boolean, signal: AbortSignal) => Promise<EntryActionResult>
  removeRecent?: (id: string, signal: AbortSignal) => Promise<EntryActionResult>
  unshareRecent?: (id: string, signal: AbortSignal) => Promise<EntryActionResult>
  listProspectiveTriggers?: (signal: AbortSignal, workspaceId?: string) => Promise<readonly ProspectiveTriggerItem[]>
  addProspectiveTrigger?: (
    input: CreateProspectiveTriggerPayload,
    signal: AbortSignal,
    workspaceId?: string,
  ) => Promise<ProspectiveTriggerItem>
  resolveProspectiveTrigger?: (id: string, signal: AbortSignal, workspaceId?: string) => Promise<ProspectiveTriggerItem | undefined>
  snoozeProspectiveTrigger?: (
    id: string,
    snoozeUntil: string,
    signal: AbortSignal,
    workspaceId?: string,
  ) => Promise<ProspectiveTriggerItem | undefined>
  removeProspectiveTrigger?: (id: string, signal: AbortSignal, workspaceId?: string) => Promise<boolean>
  dismissRippleAlert?: (alertId: string, signal: AbortSignal, targetRecordId?: MemoryId) => Promise<boolean>
  resolveConflictPair?: (
    olderId: MemoryId,
    newerId: MemoryId,
    action: ConflictArbitrationAction,
    signal: AbortSignal,
  ) => Promise<ResolveConflictResult>
  loadGraphRecords?: (signal: AbortSignal, maxRecords?: number) => Promise<readonly MemoryRecord[]>
}
/** 个人待办由桌宠 Host 统一保存。 */
export interface PersonalTodo { id: string; text: string; dueAt: number | null; done: boolean; updatedAt: number }
/** 对同一 Host 待办库的用户操作；调用者负责取消。 */
export interface PersonalTodoActions {
  available(): boolean
  list(signal: AbortSignal): Promise<readonly PersonalTodo[]>
  add(input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<void>
  update(
    id: string, patch: { text?: string; dueAt?: number | null; done?: boolean }, expectedUpdatedAt: number, signal: AbortSignal,
  ): Promise<void>
  remove(id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<void>
}

/** Only the authenticated user page can prepare and commit its exact Host preview. */
export interface MemoryOwnerInjected {
  subscribeChanges?: MemoryChangeSubscription
  listEscalations?: MemoryEntryInjected['listEscalations']
  acknowledgeEscalation?: MemoryEntryInjected['acknowledgeEscalation']
  setMemoryPreference?: MemoryEntryInjected['setPreference']
  companionActions?: CompanionHumanActions
  todoActions?: PersonalTodoActions
  getLifeHeroSnapshot?: CompanionHumanActions['getLifeHeroSnapshot']
  getProactiveBudget?: CompanionHumanActions['getProactiveBudget']
  setProactiveBudget?: CompanionHumanActions['setProactiveBudget']
  setAmbientSight?: CompanionHumanActions['setAmbientSight']
  consolidateNow?: CompanionHumanActions['consolidateNow']
  getCueStatus?: CompanionHumanActions['getCueStatus']
  getPetDigest?: CompanionHumanActions['getPetDigest']
  getDailyBriefing?: CompanionHumanActions['getDailyBriefing']
  requestReview?: (sessionId: SessionId, signal: AbortSignal) => Promise<{ text: string }>
  verifyLedger?: (signal: AbortSignal) => Promise<MemoryLedgerReport>
  inspectHealth?: (signal: AbortSignal) => Promise<MemoryHealthReport>
  runDreamHygiene?: (signal: AbortSignal) => Promise<MemoryDreamHygieneResult>
  promoteToGlobal?: (id: MemoryId, signal: AbortSignal) => Promise<EntryActionResult>
  reverifyRecord?: (id: MemoryId, signal: AbortSignal) => Promise<EntryActionResult>
  listDueStudyReviews?: (signal: AbortSignal, limit?: number) => Promise<readonly MemoryDueStudyReviewItem[]>
  recordStudyReview?: (id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal) => Promise<{ promotedToMastered?: boolean }>
  listPendingSuggestions?: MemoryEntryInjected['listPendingSuggestions']
  settlePendingSuggestions?: MemoryEntryInjected['settlePendingSuggestions']
  dismissPendingSuggestions?: MemoryEntryInjected['dismissPendingSuggestions']
  rollbackCausalClosure?: (targetId: string, signal: AbortSignal) => Promise<EntryActionResult>
  scanLocalCardEdits?: (signal: AbortSignal) => Promise<MemoryLocalCardScanReport>
  commitLocalCardEdits?: (
    diffs: readonly MemoryLocalCardDiff[],
    signal: AbortSignal,
  ) => Promise<{ updated: number; deleted: number; skipped: number }>
  prepareMemory: (command: MemoryOwnerCommand, signal: AbortSignal) => Promise<MemoryOwnerPlan>
  commitMemory: (planId: string, signal: AbortSignal) => Promise<MemoryOwnerResult>
  cancelMemory: (planId: string, signal: AbortSignal) => Promise<void>
  importOwnerMemory?: (item: MemoryOwnerBackupImportPayload, signal: AbortSignal) => Promise<EntryActionResult>
  removeRecent?: (id: string, signal: AbortSignal) => Promise<void>
  unshareRecent?: (id: string, signal: AbortSignal) => Promise<void>
  listProspectiveTriggers?: MemoryEntryInjected['listProspectiveTriggers']
  addProspectiveTrigger?: MemoryEntryInjected['addProspectiveTrigger']
  resolveProspectiveTrigger?: MemoryEntryInjected['resolveProspectiveTrigger']
  snoozeProspectiveTrigger?: MemoryEntryInjected['snoozeProspectiveTrigger']
  removeProspectiveTrigger?: MemoryEntryInjected['removeProspectiveTrigger']
  dismissRippleAlert?: MemoryEntryInjected['dismissRippleAlert']
  resolveConflictPair?: MemoryEntryInjected['resolveConflictPair']
  loadGraphRecords?: MemoryEntryInjected['loadGraphRecords']
}
/** Injected form store and actions for the system settings `'avenlo-memory'` section. */
export interface MemorySettingsInjected {
  readonly embedding: SettingsFormActions
  readonly hooks: {
    readonly embeddingSettings: SnapshotStore<MemoryEmbeddingSettingsState>
  }
  /** Re-fetch the live Host settings configuration (e.g. after loading timeout). */
  readonly retryConfig?: (() => void | Promise<void>) | undefined
  /** Read the live resolved local directory where memory files are stored on disk. */
  readonly readStorageDir?: ((signal?: AbortSignal) => Promise<string | undefined>) | undefined
  /** Trigger incremental non-blocking background vector index warmup. */
  readonly warmVectors?: ((signal?: AbortSignal) => Promise<{ readonly warmed: number; readonly skipped: boolean }>) | undefined
}
/** Framework locale observable injected alongside slot faces so UI copy uses the active locale directly. */
export interface MemoryLocaleHookFace {
  readonly hooks: {
    readonly locale: ObservableSnapshot<LocaleSnapshot>
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface ResourceProtocolMap { avenlomemory: MemoryPageView; avenloowner: MemoryPageView; avenlolifestyle: CompanionLifestyleView }
}
