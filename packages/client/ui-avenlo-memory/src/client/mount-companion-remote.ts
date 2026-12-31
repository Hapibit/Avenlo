/** Companion Remote adapters: proactive budget, daily briefing, life hero snapshots, and human actions. */
import type { Context } from '@deepseek-ai/cordis'
import type { QqUiAssembly } from './contract/qq-contract.ts'
import {
  callOptionalMethod,
  getOptionalMethod,
  isClientStudyPedagogyMode,
  isPlainRecord,
  pickDefined,
  sanitizeClientStudySourceRef,
  unwrapDynamicReply,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type {
  CompanionAmbientNow, CompanionAmbientPromiseItem, CompanionAmbientTimelineItem,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { firstPetFrame } from './companion-appearance.ts'
import type {
  CompanionProactiveBudget, CompanionVibePreset,
} from './CompanionCapsule.tsx'
import type {
  CompanionDailyBriefingCue, CompanionDailyBriefingItem, CompanionDailyBriefingSource,
  CompanionExtendedPetAction, CompanionHumanActions, CompanionLearningHighlight, CompanionLifeHeroSnapshot,
  CompanionProactiveBudgetPatch, CompanionRelationshipMilestone, CompanionRelationshipStageId,
  CompanionRelationshipSummary, CompanionTeachingStyle, PersonalTodoActions,
} from './types.ts'
import {
  bindCompanionGrowthEvolutionActions, bindCompanionInsightActions, createPersonalTodoActions,
  parseHeroLatestDiary, parseLifeSchedulerStatus,
} from './companion-todo-fallback.ts'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { requestStyleTrial } from './style-trial.ts'
import {
  callBestEffort,
  finiteNum,
  isVibePreset,
  localCalendarDay,
  logOptionalError,
  nonEmptyString,
  optionalCompanion,
  optionalService,
  prefillSessionDraftInContext,
  readAvailableRootSessions,
  VIBE_PROACTIVITY_FALLBACK,
  type DebugLogger,
  type LiveExpressionTracker,
} from './mount-helpers.ts'
import {
  readCueStatusFromRemote,
  readPetDigestFromRemote,
  runConsolidateNowOnRemote,
} from './mount-memory-remote.ts'

const PROACTIVE_FALLBACK_STORAGE_KEY = 'avenlo.companion.proactive-budget.v1'

function parseProactiveReply(raw: unknown): Partial<CompanionProactiveBudget> {
  if (!isPlainRecord(raw)) return {}
  return pickDefined({
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    vibePreset: isVibePreset(raw.vibePreset) ? raw.vibePreset : undefined,
    ambientSightEnabled: typeof raw.ambientSightEnabled === 'boolean' ? raw.ambientSightEnabled : undefined,
    voiceEnabled: typeof raw.voiceEnabled === 'boolean' ? raw.voiceEnabled : undefined,
    voiceHotkey: typeof raw.voiceHotkey === 'string' ? raw.voiceHotkey : undefined,
    dailyTurnsUsed: finiteNum(raw.dailyTurnsUsed),
    dailyTokensUsed: finiteNum(raw.dailyTokensUsed),
    dailyMaxTurns: finiteNum(raw.dailyMaxTurns),
    dailyMaxTokens: finiteNum(raw.dailyMaxTokens),
  })
}

async function readInitialPetSnapshot(
  pet: object,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<Partial<CompanionProactiveBudget>> {
  try {
    const frame = await firstPetFrame(pet, signal)
    if (!isPlainRecord(frame?.profile)) return {}
    const profile = frame.profile
    return pickDefined({
      ...parseProactiveReply(isPlainRecord(profile.proactiveChat) ? profile.proactiveChat : undefined),
      ambientSightEnabled: typeof profile.ambientSightEnabled === 'boolean' ? profile.ambientSightEnabled : undefined,
      dailyTurnsUsed: undefined,
      dailyTokensUsed: undefined,
    })
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloPet.readInitialSnapshot', error, signal)
    return {}
  }
}

function readLocalProactiveFallback(logger?: DebugLogger): Partial<CompanionProactiveBudget> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(PROACTIVE_FALLBACK_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return {}
    return parseProactiveReply(JSON.parse(raw))
  } catch (error: unknown) {
    logOptionalError(logger, 'localStorage.readProactiveFallback', error)
    return {}
  }
}

function writeLocalProactiveFallback(patch: CompanionProactiveBudgetPatch, logger?: DebugLogger): Partial<CompanionProactiveBudget> {
  const merged: Partial<CompanionProactiveBudget> = {
    ...readLocalProactiveFallback(logger),
    ...pickDefined({
      enabled: patch.enabled,
      vibePreset: patch.vibePreset,
      ambientSightEnabled: patch.ambientSightEnabled,
      voiceEnabled: patch.voiceEnabled,
      voiceHotkey: patch.voiceHotkey,
      dailyMaxTurns: patch.dailyMaxTurns,
      dailyMaxTokens: patch.dailyMaxTokens,
    }),
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROACTIVE_FALLBACK_STORAGE_KEY, JSON.stringify(merged))
    } catch (error: unknown) {
      logOptionalError(logger, 'localStorage.writeProactiveFallback', error)
    }
  }
  return merged
}

async function readProactiveFromCompanionFallback(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Partial<CompanionProactiveBudget>> {
  const local = readLocalProactiveFallback(ctx.logger)
  const companion = optionalCompanion(ctx)
  if (companion === undefined) return local
  let lifePart: Partial<CompanionProactiveBudget> = {}
  try {
    const raw = await callOptionalMethod(companion, 'lifeOverview', localCalendarDay(), signal)
    const settings = isPlainRecord(raw) && isPlainRecord(raw.settings) ? raw.settings : undefined
    if (settings !== undefined) {
      lifePart = pickDefined({
        enabled: typeof settings.proactiveEnabled === 'boolean' ? settings.proactiveEnabled : undefined,
        voiceEnabled: typeof settings.proactiveVoiceEnabled === 'boolean' ? settings.proactiveVoiceEnabled : undefined,
        voiceHotkey: typeof settings.proactiveVoiceHotkey === 'string' ? settings.proactiveVoiceHotkey : undefined,
        dailyMaxTurns: finiteNum(settings.proactiveDailyMaxTurns),
        dailyMaxTokens: finiteNum(settings.proactiveDailyMaxTokens),
      })
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.lifeOverview', error, signal)
  }
  let heroVibe: CompanionVibePreset | undefined
  try {
    const rawHero = await callOptionalMethod(companion, 'getLifeHeroSnapshot', sessionId, signal)
    if (isPlainRecord(rawHero) && isVibePreset(rawHero.vibePreset)) {
      heroVibe = rawHero.vibePreset
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
  }
  return pickDefined({
    ...local,
    ...lifePart,
    vibePreset: heroVibe ?? lifePart.vibePreset ?? local.vibePreset,
  })
}

/**
 * Read the companion proactive-budget settings from remote pet/companion services with local fallback.
 * @param ctx - Client Cordis context holding optional remote service proxies.
 * @param sessionId - Optional active session id used for fallback queries.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @returns Partial proactive-budget snapshot parsed from remote or fallback state.
 */
export async function readProactiveBudgetFromRemotes(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Partial<CompanionProactiveBudget>> {
  const pet = optionalService(ctx, 'remote:avenloPet')
  if (pet === undefined) return readProactiveFromCompanionFallback(ctx, sessionId, signal)
  const hasSettingsReader = getOptionalMethod(pet, 'getProactiveSettings') !== undefined
  const hasBudgetReader = hasSettingsReader || getOptionalMethod(pet, 'getProactiveBudget') !== undefined
  if (hasBudgetReader) {
    try {
      const raw = hasSettingsReader
        ? await callOptionalMethod(pet, 'getProactiveSettings', {}, signal)
        : await callOptionalMethod(pet, 'getProactiveBudget', signal)
      return parseProactiveReply(raw)
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.getProactiveSettings', error, signal)
      return readInitialPetSnapshot(pet, signal, ctx.logger)
    }
  }
  return readInitialPetSnapshot(pet, signal, ctx.logger)
}

export async function setVibePresetOnCompanion(
  ctx: Context,
  preset: CompanionVibePreset,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<void> {
  const companion = optionalCompanion(ctx)
  if (companion !== undefined) {
    if (getOptionalMethod(companion, 'setVibePreset') !== undefined) {
      await callOptionalMethod(companion, 'setVibePreset', preset, signal)
    } else if (getOptionalMethod(companion, 'setProactivity') !== undefined) {
      await callOptionalMethod(companion, 'setProactivity', VIBE_PROACTIVITY_FALLBACK[preset], signal)
    } else if (typeof companion.setSilent === 'function') {
      unwrapDynamicReply(await companion.setSilent(preset === 'focus-silent', signal))
    }
  }
  liveExpression?.update({ silent: preset === 'focus-silent' })
}

/**
 * Persist a companion proactive-budget patch to remote pet/companion services and sync local fallback.
 * @param ctx - Client Cordis context holding optional remote service proxies.
 * @param patch - Partial proactive-budget update requested by the user.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @param liveExpression - Optional live-expression tracker updated when silent vibe changes.
 * @returns Resulting partial proactive-budget snapshot after persistence.
 */
export async function writeProactiveBudgetToRemotes(
  ctx: Context,
  patch: CompanionProactiveBudgetPatch,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<Partial<CompanionProactiveBudget>> {
  const pet = optionalService(ctx, 'remote:avenloPet')
  const methodName = pet === undefined
    ? undefined
    : getOptionalMethod(pet, 'setProactiveBudget') !== undefined
      ? 'setProactiveBudget'
      : getOptionalMethod(pet, 'setProactiveSettings') !== undefined
        ? 'setProactiveSettings'
        : undefined
  if (methodName !== undefined && pet !== undefined) {
    const raw = await callOptionalMethod(pet, methodName, patch, signal)
    if (patch.vibePreset !== undefined) {
      liveExpression?.update({ silent: patch.vibePreset === 'focus-silent' })
    }
    const parsed = parseProactiveReply(raw)
    writeLocalProactiveFallback(patch, ctx.logger)
    return parsed
  }
  if (patch.vibePreset !== undefined) {
    await setVibePresetOnCompanion(ctx, patch.vibePreset, signal, liveExpression)
  }
  const lifeSettingsPatch = pickDefined({
    proactiveEnabled: patch.enabled,
    proactiveVoiceEnabled: patch.voiceEnabled,
    proactiveVoiceHotkey: patch.voiceHotkey,
    proactiveDailyMaxTurns: patch.dailyMaxTurns,
    proactiveDailyMaxTokens: patch.dailyMaxTokens,
  })
  if (Object.keys(lifeSettingsPatch).length > 0) {
    try {
      await callOptionalMethod(optionalCompanion(ctx), 'applyLife', { kind: 'settings', settings: lifeSettingsPatch }, signal)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!message.includes('unknown setting')) throw err
    }
  }
  return writeLocalProactiveFallback(patch, ctx.logger)
}

function isBriefingSource(value: unknown): value is CompanionDailyBriefingSource {
  return value === 'pet-todo' || value === 'companion-promise' || value === 'memory-promise'
}

function endOfLocalDayMs(nowMs: number): number {
  const now = new Date(nowMs)
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime()
}

function isBriefingCue(value: unknown): value is CompanionDailyBriefingCue {
  return value === 'overdue'
    || value === 'due-soon'
    || value === 'time-window'
    || value === 'tomorrow'
    || value === 'return-greeting'
    || value === 'idle-gentle'
}

function parseDailyBriefingItems(raw: unknown): readonly CompanionDailyBriefingItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .flatMap((entry): readonly CompanionDailyBriefingItem[] => {
      const id = nonEmptyString(entry.id) ?? ''
      const text = nonEmptyString(entry.text) ?? ''
      if (id.length === 0 || text.length === 0 || !isBriefingSource(entry.source)) return []
      const dueAt = finiteNum(entry.dueAt)
      return [pickDefined({
        id,
        source: entry.source,
        text,
        dueAt: dueAt !== undefined && dueAt > 0 ? dueAt : undefined,
        targetDate: nonEmptyString(entry.targetDate),
        triggerCue: isBriefingCue(entry.triggerCue) ? entry.triggerCue : 'idle-gentle',
        priority: finiteNum(entry.priority) ?? 30,
        rawId: nonEmptyString(entry.rawId),
        updatedAt: finiteNum(entry.updatedAt),
      })]
    })
}

function normalizeBriefingKey(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replaceAll(/[\p{P}\p{S}\s]+/gu, '')
}

function isRelationshipStageId(value: unknown): value is CompanionRelationshipStageId {
  return value === 'acquaintance'
    || value === 'warming'
    || value === 'partner'
    || value === 'tacit'
    || value === 'soulmate'
}

function isExtendedPetAction(value: unknown): value is CompanionExtendedPetAction {
  return value === 'sleep'
    || value === 'wake'
    || value === 'feed'
    || value === 'petting'
    || value === 'drink'
    || value === 'poke'
    || value === 'tickle'
    || value === 'soothe'
    || value === 'tail-slap'
    || value === 'sulking'
}

function parseAmbientSnapshot(raw: unknown): CompanionAmbientNow {
  const obj = isPlainRecord(raw) ? raw : {}
  const duePromises: CompanionAmbientPromiseItem[] = Array.isArray(obj.duePromises)
    ? obj.duePromises
      .filter(isPlainRecord)
      .filter(p => typeof p.id === 'string' && typeof p.text === 'string')
      .map(p => ({
        id: String(p.id),
        text: String(p.text),
        targetDate: typeof p.targetDate === 'string' ? p.targetDate : '',
      }))
    : []
  const timeline: CompanionAmbientTimelineItem[] = Array.isArray(obj.timeline)
    ? obj.timeline
      .filter(isPlainRecord)
      .filter(row => typeof row.title === 'string')
      .map((row): CompanionAmbientTimelineItem => {
        const kind: CompanionAmbientTimelineItem['kind'] = row.kind === 'plan' || row.kind === 'rest' ? row.kind : 'routine'
        return pickDefined({
          title: String(row.title),
          location: typeof row.location === 'string' ? row.location : undefined,
          start: typeof row.start === 'string' ? row.start : '',
          end: typeof row.end === 'string' ? row.end : '',
          kind,
          active: row.active === true,
        })
      })
    : []
  return {
    simulated: true,
    activity: typeof obj.activity === 'string' ? obj.activity : '',
    location: typeof obj.location === 'string' ? obj.location : '',
    start: typeof obj.start === 'string' ? obj.start : '',
    end: typeof obj.end === 'string' ? obj.end : '',
    resting: obj.resting === 'nap' || obj.resting === 'sleep' ? obj.resting : 'awake',
    duePromises,
    timeline,
    summary: typeof obj.summary === 'string' ? obj.summary : '',
  }
}

function parseRelationshipSnapshot(raw: unknown): CompanionRelationshipSummary {
  const obj = isPlainRecord(raw) ? raw : {}
  const milestones: CompanionRelationshipMilestone[] = Array.isArray(obj.milestones)
    ? obj.milestones
      .filter(isPlainRecord)
      .filter(m => typeof m.id === 'string' && typeof m.title === 'string')
      .map((m): CompanionRelationshipMilestone => pickDefined({
        id: String(m.id),
        title: String(m.title),
        detail: typeof m.detail === 'string' ? m.detail : '',
        achieved: m.achieved === true,
        achievedAt: finiteNum(m.achievedAt),
      }))
    : []
  return pickDefined({
    stageId: isRelationshipStageId(obj.stageId) ? obj.stageId : 'acquaintance',
    stageLabel: typeof obj.stageLabel === 'string' ? obj.stageLabel : '',
    toneHint: typeof obj.toneHint === 'string' ? obj.toneHint : '',
    score: finiteNum(obj.score) ?? 0,
    progressPercent: finiteNum(obj.progressPercent) ?? 0,
    nextStageLabel: typeof obj.nextStageLabel === 'string' ? obj.nextStageLabel : undefined,
    companionDays: finiteNum(obj.companionDays) ?? 1,
    promisesKept: finiteNum(obj.promisesKept) ?? 0,
    milestones,
  })
}

export function parseLifeHeroSnapshot(raw: Record<string, unknown>): CompanionLifeHeroSnapshot {
  const vitalsObj = isPlainRecord(raw.vitals) ? raw.vitals : {}
  const momentObj = isPlainRecord(raw.recentPetMoment) ? raw.recentPetMoment : undefined
  const recentPetMoment = momentObj !== undefined
    && isExtendedPetAction(momentObj.kind)
    && typeof momentObj.summary === 'string'
    ? {
      kind: momentObj.kind,
      at: finiteNum(momentObj.at) ?? 0,
      expiresAt: finiteNum(momentObj.expiresAt) ?? 0,
      summary: momentObj.summary,
    }
    : undefined
  const rawTeachingStyle = raw.teachingStyle
  const teachingStyle: CompanionTeachingStyle = rawTeachingStyle === 'analogy-first'
    || rawTeachingStyle === 'hands-on-lab'
    || rawTeachingStyle === 'concise-direct'
    || rawTeachingStyle === 'balanced'
    ? rawTeachingStyle
    : 'balanced'
  const recentLearningHighlights = Array.isArray(raw.recentLearningHighlights)
    ? raw.recentLearningHighlights
      .filter(isPlainRecord)
      .flatMap((entry): readonly CompanionLearningHighlight[] => {
        const topic = nonEmptyString(entry.topic) ?? ''
        const kind: CompanionLearningHighlight['kind'] | undefined = entry.kind === 'aha'
          ? 'aha'
          : entry.kind === 'confused'
            ? 'confused'
            : entry.kind === 'explored'
              ? 'explored'
              : undefined
        if (!topic || kind === undefined) return []
        let sourceDoc: { readonly path: string; readonly page?: number } | undefined
        if (isPlainRecord(entry.sourceDoc)) {
          const docPath = nonEmptyString(entry.sourceDoc.path) ?? ''
          if (docPath.length > 0) {
            const rawPage = entry.sourceDoc.page
            const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : undefined
            sourceDoc = pickDefined({ path: docPath, page })
          }
        }
        const sourceRef = sanitizeClientStudySourceRef(entry.sourceRef)
        return [pickDefined({
          topic,
          title: nonEmptyString(entry.title),
          kind,
          at: finiteNum(entry.at) ?? 0,
          sessionId: nonEmptyString(entry.sessionId),
          graphFilePath: nonEmptyString(entry.graphFilePath) ?? sourceRef?.graphFilePath,
          sourceDoc,
          sourceRef,
        })]
      })
      .slice(0, 16)
    : undefined
  return pickDefined({
    name: typeof raw.name === 'string' ? raw.name : '',
    silent: raw.silent === true,
    moodLabel: typeof raw.moodLabel === 'string' ? raw.moodLabel : '',
    bodyEnabled: typeof raw.bodyEnabled === 'boolean' ? raw.bodyEnabled : undefined,
    moodEnabled: typeof raw.moodEnabled === 'boolean' ? raw.moodEnabled : undefined,
    vitals: {
      hunger: finiteNum(vitalsObj.hunger) ?? 0,
      thirst: finiteNum(vitalsObj.thirst) ?? 0,
      sleepiness: finiteNum(vitalsObj.sleepiness) ?? 0,
      label: typeof vitalsObj.label === 'string' ? vitalsObj.label : '',
    },
    ambientNow: parseAmbientSnapshot(raw.ambientNow),
    recentPetMoment,
    relationship: parseRelationshipSnapshot(raw.relationship),
    autoScheduleEnabled: raw.autoScheduleEnabled !== false,
    diaryHour: finiteNum(raw.diaryHour) ?? 23,
    vibePreset: isVibePreset(raw.vibePreset) ? raw.vibePreset : 'normal-buddy',
    teachingStyle,
    studyMode: isClientStudyPedagogyMode(raw.studyMode) ? raw.studyMode : undefined,
    recentLearningHighlights: recentLearningHighlights !== undefined && recentLearningHighlights.length > 0
      ? recentLearningHighlights
      : undefined,
    latestDiary: parseHeroLatestDiary(raw.latestDiary),
    diaryCount: Math.max(0, Math.floor(finiteNum(raw.diaryCount) ?? 0)),
    lifeSchedulerStatus: parseLifeSchedulerStatus(raw.lifeSchedulerStatus),
  })
}

/** Optional pet namespace with seamless companion SQLite fallback; never mounts pet a second time. */
export function personalTodoActions(ctx: Context): PersonalTodoActions {
  return createPersonalTodoActions(ctx)
}

/**
 * Read daily briefing items from the pet Remote when available, falling back to
 * local aggregation across personal todos, companion life hero promises, and memory promises.
 * @param ctx - Client Cordis context.
 * @param sessionId - Optional active Session id used to scope remote reads.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @returns Deduplicated briefing items ordered by priority.
 */
export async function readDailyBriefingFromRemotes(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionDailyBriefingItem[]> {
  const pet = optionalService(ctx, 'remote:avenloPet')
  if (getOptionalMethod(pet, 'getDailyBriefing') !== undefined) {
    try {
      return parseDailyBriefingItems(
        await callOptionalMethod(pet, 'getDailyBriefing', { ...(sessionId ? { sessionId } : {}), maxItems: 6 }, signal),
      )
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.getDailyBriefing', error, signal)
    }
  }

  const byKey = new Map<string, CompanionDailyBriefingItem>()
  const nowMs = Date.now()
  const endTodayMs = endOfLocalDayMs(nowMs)
  const endTomorrowMs = endTodayMs + 86_400_000
  const today = localCalendarDay()
  const pushUnique = (item: CompanionDailyBriefingItem): void => {
    const key = normalizeBriefingKey(item.text)
    if (!key) return
    const existing = byKey.get(key)
    if (
      existing === undefined
      || item.priority > existing.priority
      || (item.priority === existing.priority && item.id.localeCompare(existing.id) < 0)
    ) {
      byKey.set(key, item)
    }
  }

  const todos = personalTodoActions(ctx)
  if (todos.available()) {
    try {
      const list = await todos.list(signal)
      for (const todo of list) {
        if (todo.done) continue
        const dueAt = todo.dueAt !== null && todo.dueAt > 0 ? todo.dueAt : undefined
        const triggerCue: CompanionDailyBriefingCue = dueAt === undefined
          ? 'idle-gentle'
          : dueAt <= nowMs
            ? 'overdue'
            : dueAt - nowMs <= 2 * 60 * 60_000
              ? 'due-soon'
              : dueAt <= endTodayMs
                ? 'time-window'
                : dueAt <= endTomorrowMs
                  ? 'tomorrow'
                  : 'idle-gentle'
        const priority = triggerCue === 'overdue'
          ? 103
          : triggerCue === 'due-soon'
            ? 88
            : triggerCue === 'time-window'
              ? 68
              : triggerCue === 'tomorrow'
                ? 52
                : dueAt === undefined
                  ? 33
                  : 43
        pushUnique({
          id: `todo:${todo.id}`,
          source: 'pet-todo',
          text: todo.text,
          ...(dueAt === undefined ? {} : { dueAt }),
          triggerCue,
          priority,
          rawId: todo.id,
          updatedAt: todo.updatedAt,
        })
      }
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.todos.list', error, signal)
    }
  }

  try {
    const rawHero = await callOptionalMethod(optionalCompanion(ctx), 'getLifeHeroSnapshot', sessionId, signal)
    if (isPlainRecord(rawHero)) {
      const hero = parseLifeHeroSnapshot(rawHero)
      for (const promise of hero.ambientNow.duePromises) {
        const triggerCue: CompanionDailyBriefingCue = promise.targetDate && promise.targetDate < today
          ? 'overdue'
          : promise.targetDate === today
            ? 'time-window'
            : 'idle-gentle'
        const priority = triggerCue === 'overdue' ? 92 : triggerCue === 'time-window' ? 72 : 42
        pushUnique({
          id: `promise:${promise.id}`,
          source: 'companion-promise',
          text: promise.text,
          ...(promise.targetDate ? { targetDate: promise.targetDate } : {}),
          triggerCue,
          priority,
          rawId: promise.id,
        })
      }
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
  }

  try {
    const digestItems = await readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal)
    for (const item of digestItems) {
      if (item.kind !== 'promise') continue
      pushUnique({
        id: `mem:${item.id}`,
        source: 'memory-promise',
        text: item.summary || item.text,
        triggerCue: 'return-greeting',
        priority: 31,
        rawId: item.id,
      })
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'avenloMemory.getPetDigest', error, signal)
  }

  return [...byKey.values()]
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
    .slice(0, 6)
}

export function sharedCompanionBriefingActions(
  ctx: Context,
  liveExpression?: LiveExpressionTracker,
): Pick<
  CompanionHumanActions,
  'getProactiveBudget' | 'setProactiveBudget' | 'consolidateNow' | 'getCueStatus' | 'getPetDigest' | 'getDailyBriefing'
> {
  return {
    getProactiveBudget: (signal, sessionId) => readProactiveBudgetFromRemotes(ctx, sessionId, signal),
    setProactiveBudget: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (sessionId, trigger, signal) =>
      runConsolidateNowOnRemote(ctx.remote.avenloMemory, sessionId, trigger, signal, liveExpression),
    getCueStatus: async (sessionId, signal) =>
      (await readCueStatusFromRemote(ctx.remote.avenloMemory, sessionId, signal, liveExpression, ctx.logger))
      ?? { count: 0, shouldPrompt: false },
    getPetDigest: (signal, sessionId) => readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal),
    getDailyBriefing: (signal, sessionId) => readDailyBriefingFromRemotes(ctx, sessionId, signal),
  }
}

export function humanCompanionActions(
  ctx: Context,
  liveExpression?: LiveExpressionTracker,
  fallbackSessionId?: SessionId,
  qqAssembly?: QqUiAssembly,
): CompanionHumanActions {
  const companion = () => {
    const remote = optionalCompanion(ctx)
    if (remote === undefined) throw new Error('Avenlo companion Remote is unavailable')
    return remote
  }
  const runSilentGeneration = async (kind: Parameters<NonNullable<CompanionHumanActions['generate']>>[1], date: string, signal: AbortSignal): Promise<boolean> => {
    const remote = companion()
    if (getOptionalMethod(remote, 'generateLifeSilently') === undefined) return false
    await callOptionalMethod(remote, 'generateLifeSilently', kind, date, signal)
    return true
  }
  const qqRemote = qqAssembly?.createQqRemoteBridge?.(ctx, () => {
    callBestEffort(ctx.logger, 'qq.panicSilent', optionalCompanion(ctx), 'setSilent', undefined, true)
  })
  const qqPane = qqAssembly?.QqCompanionPane
  return {
    ...(qqRemote === undefined ? {} : { qqRemote }),
    ...(qqPane === undefined ? {} : { qqPane }),
    readDayPlan: async (date, signal) => unwrapDynamicReply(await companion().readDayPlan(date, signal)),
    applyLife: async (command, signal) => { unwrapDynamicReply(await companion().applyLife(command, signal)) },
    configureAutoSchedule: async (enabled, sessionId, signal) =>
      unwrapDynamicReply(await companion().configureAutoSchedule(enabled, sessionId, signal)),
    getLifeHeroSnapshot: async (signal, sessionId) => {
      const remote = companion()
      if (getOptionalMethod(remote, 'getLifeHeroSnapshot') === undefined) {
        throw new Error('avenloCompanion: getLifeHeroSnapshot is unavailable')
      }
      const raw = await callOptionalMethod(remote, 'getLifeHeroSnapshot', sessionId, signal)
      if (!isPlainRecord(raw)) {
        throw new Error('avenloCompanion: invalid hero snapshot response')
      }
      return parseLifeHeroSnapshot(raw)
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const remote = companion()
      if (getOptionalMethod(remote, 'setTeachingStyle') === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      await callOptionalMethod(remote, 'setTeachingStyle', style, signal)
    },
    prefillSessionDraft: (sessionId, text) => prefillSessionDraftInContext(ctx, sessionId, text),
    ...sharedCompanionBriefingActions(ctx, liveExpression),
    listRootSessions: () => readAvailableRootSessions(ctx),
    removeLifeHistory: async (target, signal) => { unwrapDynamicReply(await companion().removeLifeHistory(target, signal)) },
    updateBody: async (update, signal) => { unwrapDynamicReply(await companion().updateBody(update, signal)) },
    actBody: async (action, day, signal) =>
      parseBodyActionOutcome(unwrapDynamicReply(await companion().actBody(action, day, signal))),
    generate: async (sessionId, kind, date, signal) => {
      if (await runSilentGeneration(kind, date, signal)) return
      unwrapDynamicReply(await companion().enqueueGeneration(sessionId, kind, date, signal))
    },
    generateSilently: async (kind, date, signal) => {
      if (!await runSilentGeneration(kind, date, signal)) {
        throw new Error('companion: 后台静默生成暂不可用。')
      }
    },
    tryStyle: (sessionId, signal) => requestStyleTrial(async (target, requestSignal) => {
      const value: unknown = unwrapDynamicReply(await companion().enqueueStyleTrial(target, requestSignal))
      if (typeof value !== 'object' || value === null || !('text' in value) || typeof value.text !== 'string') {
        throw new Error('companion: style preview did not return text')
      }
      return value.text
    }, sessionId, signal),
    evolveGrowth: async (sessionId, signal, scope = 'current') =>
      unwrapDynamicReply(await companion().requestGrowthEvolution(sessionId, scope, signal)),
    clearGrowth: async signal => unwrapDynamicReply(await companion().clearGrowth(signal)),
    personaBaseline: async signal => unwrapDynamicReply(await companion().personaBaseline(signal)),
    savePersonaBaseline: async (signal) => { unwrapDynamicReply(await companion().savePersonaBaseline(signal)) },
    restorePersonaBaseline: async signal => unwrapDynamicReply(await companion().restorePersonaBaseline(signal)),
    setSilent: async (silent, signal) => { unwrapDynamicReply(await companion().setSilent(silent, signal)) },
    ambientOverview: async signal => unwrapDynamicReply(await companion().ambientOverview(signal)),
    watchAmbient: signal => companion().watchAmbient(signal),
    savePersona: async (update, expected, signal) => unwrapDynamicReply(await companion().savePersona(update, expected, signal)).persona,
    setGrowthEnabled: async (enabled, signal) => { unwrapDynamicReply(await companion().setGlobalGrowthEnabled(enabled, signal)) },
    addGrowth: async (text, signal) => unwrapDynamicReply(await companion().addGrowth(text, signal)),
    editGrowth: async (id, update, signal) => unwrapDynamicReply(await companion().editGrowth(id, update, signal)).persona,
    removeGrowth: async (id, signal) => unwrapDynamicReply(await companion().removeGrowth(id, signal)).persona,
    ...bindCompanionInsightActions(() => optionalCompanion(ctx)),
    ...bindCompanionGrowthEvolutionActions(
      () => optionalCompanion(ctx),
      () => {
        if (fallbackSessionId !== undefined) return fallbackSessionId
        const sessions = readAvailableRootSessions(ctx)
        return (sessions.find(item => item.live)?.id ?? sessions[0]?.id) as SessionId | undefined
      },
    ),
  }
}
