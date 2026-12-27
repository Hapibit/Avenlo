/** Companion identity, daily briefing and on-demand details. */
import type React from 'react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconClockOutlineRegular, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BodyAction, CompanionSnapshot, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryRecord, RecentNote } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { BodyActionFeedback, type BodyActionFeedbackState } from './BodyActionFeedback.tsx'
import {
  COMPANION_TEACHING_STYLE_CHANGED_EVENT,
  TEACHING_STYLE_DESC_KEYS,
  TEACHING_STYLE_OPTIONS,
  VIBE_DESC_KEYS,
  VIBE_OPTIONS,
  dispatchTeachingStyleChanged,
  resolveSessionPrefillResult,
  useTeachingStyleSync,
  type CompanionProactiveBudget,
  type CompanionVibePreset,
} from './CompanionCapsule.tsx'
import {
  CompanionLatestDiaryCard,
  SchedulerStatusReadout,
  type CompanionHeroSnapshotWithDiary,
} from './CompanionLatestDiaryCard.tsx'
import { detectDiaryLocale, translateDiary } from './companion-diary-locales.ts'
import { CompanionSegmentedFieldset } from './CompanionSegmentedFieldset.tsx'
import { formatConsolidationSkippedReason, type MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import type { MemoryKey, NS } from './locales.ts'
import type {
  CompanionDailyBriefingCue,
  CompanionDailyBriefingItem,
  CompanionDailyBriefingSource,
  CompanionHumanActions,
  CompanionLearningHighlight,
  CompanionLifestyleTab,
  CompanionPetDigestItem,
  CompanionRelationshipStageId,
  CompanionRootSessionOption,
  CompanionTeachingStyle,
  MemoryChangeSubscription,
  PersonalTodoActions,
} from './types.ts'
import { localDay, planMinute, vitalReservePercent } from './lifestyle-helpers.ts'
import { Meter } from './LifestyleFields.tsx'
import { formatFriendlyMemoryError, withOccurrenceKeys } from './ui-helpers.ts'
import { CompanionPortrait } from './CompanionPortrait.tsx'
import css from './CompanionLifeHero.module.css'

const DEFAULT_VOICE_HOTKEY = 'Alt+Space'

/** Browser event synchronized bidirectionally with explanation cards when the companion teaching style changes. */
export { COMPANION_TEACHING_STYLE_CHANGED_EVENT }

function extractAnchorFileName(rawPath: string): string {
  const parts = rawPath.trim().split(/[/\\]+/u).filter(part => part.length > 0)
  return parts.at(-1) ?? rawPath.trim()
}

const LEARNING_KIND_KEYS: Readonly<Record<CompanionLearningHighlight['kind'], MemoryKey>> = {
  aha: 'heroLearningKindAha', explored: 'heroLearningKindExplored', confused: 'heroLearningKindConfused',
}
const LEARNING_DRAFT_KEYS: Readonly<Record<CompanionLearningHighlight['kind'], MemoryKey>> = {
  aha: 'heroLearningDraftAha', explored: 'heroLearningDraftExplored', confused: 'heroLearningDraftConfused',
}

function renderActionGlyph(kind: BodyAction): React.JSX.Element {
  const path = kind === 'comfort'
    ? 'M20.8 4.9a5.5 5.5 0 0 0-7.8 0l-1 1-1-1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.3a5.5 5.5 0 0 0 0-7.8Z'
    : kind === 'annoy'
      ? 'M10 4c.8 5.8 2.2 7.2 8 8-5.8.8-7.2 2.2-8 8-.8-5.8-2.2-7.2-8-8 5.8-.8 7.2-2.2 8-8ZM19 2v5m-2.5-2.5h5'
      : 'M2 7q2.5-2.5 5 0t5 0t5 0t5 0M2 12q2.5-2.5 5 0t5 0t5 0t5 0M2 17q2.5-2.5 5 0t5 0t5 0t5 0'
  return (
    <svg className={css.heroBtnIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

const STAGE_KEYS: Readonly<Record<CompanionRelationshipStageId, MemoryKey>> = {
  acquaintance: 'heroStageAcquaintance', warming: 'heroStageWarming', partner: 'heroStagePartner', tacit: 'heroStageTacit', soulmate: 'heroStageSoulmate',
}
const DIGEST_KIND_KEYS: Readonly<Record<CompanionPetDigestItem['kind'], MemoryKey>> = {
  habit: 'heroDigestHabit', topic: 'heroDigestTopic', promise: 'heroDigestPromise',
}
const BRIEFING_SOURCE_KEYS: Readonly<Record<CompanionDailyBriefingSource, MemoryKey>> = {
  'pet-todo': 'briefingSourceTodo', 'companion-promise': 'briefingSourcePromise', 'memory-promise': 'briefingSourceMemory',
}
const BRIEFING_CUE_KEYS: Readonly<Record<CompanionDailyBriefingCue, MemoryKey>> = {
  overdue: 'briefingCueOverdue', 'due-soon': 'briefingCueDueSoon', 'time-window': 'briefingCueToday', 'return-greeting': 'briefingCueGentle', 'idle-gentle': 'briefingCueGentle',
}
const DEFAULT_HERO_BUDGET: CompanionProactiveBudget = {
  enabled: true, vibePreset: 'normal-buddy', ambientSightEnabled: false, voiceEnabled: true, voiceHotkey: DEFAULT_VOICE_HOTKEY, dailyMaxTurns: 3, dailyMaxTokens: 1500,
}

const clampPercent = (raw: number): number => (Number.isFinite(raw) ? Math.round(Math.max(0, Math.min(100, raw))) : 0)
const stripSimulatedPrefix = (raw: string): string => raw.trim().replace(/^\[(?:模拟|Simulated)\]\s*/iu, '')

function deriveFallbackDigest(
  approved: readonly MemoryRecord[],
  recent: readonly RecentNote[],
  snapshot: CompanionHeroSnapshotWithDiary | null,
): readonly CompanionPetDigestItem[] {
  const out: CompanionPetDigestItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: CompanionPetDigestItem): void => {
    const clean = (item.summary || item.text).trim()
    if (clean.length === 0 || seen.has(clean) || out.length >= 3 || needsSensitiveConfirmation(clean)) return
    seen.add(clean)
    out.push({ ...item, summary: clean })
  }
  for (const promise of snapshot?.ambientNow.duePromises ?? []) {
    pushUnique({ id: `promise-${promise.id}`, kind: 'promise', category: 'shared_experience', text: promise.text, summary: promise.text, updatedAt: promise.targetDate ?? '' })
  }
  for (const note of recent) {
    pushUnique({ id: `recent-${note.id}`, kind: 'topic', category: 'cue', text: note.text, summary: note.text, updatedAt: note.at })
  }
  for (const record of approved) {
    if (record.scope.kind !== 'global' || record.status !== 'active') continue
    pushUnique({ id: record.id, kind: record.category === 'shared_experience' ? 'topic' : 'habit', category: record.category, text: record.text, summary: record.text, updatedAt: record.lastUsedAt })
  }
  return out
}

/** Props accepted by the first-screen {@link CompanionLifeHero} dashboard. */
export interface CompanionLifeHeroProps {
  readonly t: TranslateNS<typeof NS>
  readonly persona?: PersonaRecord | undefined
  readonly current?: CompanionSnapshot | undefined
  readonly moodReason?: string | undefined
  readonly approvedMemories?: readonly MemoryRecord[] | undefined
  readonly recentNotes?: readonly RecentNote[] | undefined
  readonly petDigest?: readonly CompanionPetDigestItem[] | undefined
  readonly dailyBriefing?: readonly CompanionDailyBriefingItem[] | undefined
  readonly cueStatus?: MemoryDigestCueInfo | undefined
  readonly initialSnapshot?: CompanionHeroSnapshotWithDiary | undefined
  readonly sessionId?: SessionId | undefined
  readonly sessionOptions?: readonly CompanionRootSessionOption[] | undefined
  readonly actions?: Partial<CompanionHumanActions> | undefined
  readonly todoActions?: PersonalTodoActions | undefined
  readonly dueStudyReviewCount?: number | undefined
  readonly onOpenStudyReview?: (() => void) | undefined
  readonly subscribeChanges?: MemoryChangeSubscription | undefined
  readonly refreshToken?: number | undefined
  readonly onDataMutated?: (() => void) | undefined
  readonly onOpenLifestyle?: (() => void) | undefined
  readonly onOpenLifestyleTab?: ((tab: CompanionLifestyleTab) => void) | undefined
  readonly onOpenTodos?: (() => void) | undefined
  readonly onOpenMemory?: (() => void) | undefined
}

/**
 * Show daily actions first and keep reserves, learning and preferences in disclosures.
 * @param props - Companion snapshots, memory digest candidates, and optional Remote callbacks.
 * @returns Accessible `<section>` hero dashboard.
 */
export function CompanionLifeHero({
  t,
  persona,
  current,
  moodReason,
  approvedMemories = [],
  recentNotes = [],
  petDigest,
  dailyBriefing,
  cueStatus: externalCueStatus,
  initialSnapshot,
  sessionId,
  sessionOptions,
  actions,
  todoActions,
  dueStudyReviewCount = 0,
  onOpenStudyReview,
  subscribeChanges,
  refreshToken = 0,
  onDataMutated,
  onOpenLifestyle,
  onOpenLifestyleTab,
  onOpenTodos,
  onOpenMemory,
}: CompanionLifeHeroProps): React.JSX.Element {
  const [detail, setDetail] = useState<'diary' | 'dayplan' | 'today' | 'updates' | 'preferences' | null>(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 640px)').matches ? 'today' : null
  ))
  const disclosure = (key: NonNullable<typeof detail>) => ({
    open: detail === key,
    onOpenChange: (next: boolean) => { setDetail(next ? key : null) },
    summaryClassName: css.growthSummary ?? '',
  })
  const [snapshot, setSnapshot] = useState<CompanionHeroSnapshotWithDiary | null>(initialSnapshot ?? null)
  const [heroSettled, setHeroSettled] = useState<boolean>(
    initialSnapshot !== undefined || actions?.getLifeHeroSnapshot === undefined,
  )
  const snapshotRef = useRef<CompanionHeroSnapshotWithDiary | null>(initialSnapshot ?? null)
  snapshotRef.current = snapshot
  const [budget, setBudget] = useState<CompanionProactiveBudget>(() => ({
    ...DEFAULT_HERO_BUDGET,
    ...(initialSnapshot?.vibePreset !== undefined
      ? { vibePreset: initialSnapshot.vibePreset }
      : {}),
  }))
  const hasAutoScheduler = actions?.configureAutoSchedule !== undefined
  const [autoScheduleOn, setAutoScheduleOn] = useState<boolean>(
    hasAutoScheduler && initialSnapshot?.autoScheduleEnabled !== false,
  )
  const [teachingStyle, setTeachingStyle] = useState<CompanionTeachingStyle>(
    initialSnapshot?.teachingStyle ?? 'balanced',
  )
  const [cueState, setCueState] = useState<MemoryDigestCueInfo | undefined>(externalCueStatus)
  const [remoteDigest, setRemoteDigest] = useState<readonly CompanionPetDigestItem[] | null>(null)
  const [remoteBriefing, setRemoteBriefing] = useState<readonly CompanionDailyBriefingItem[] | null>(null)
  const [completedBriefingIds, setCompletedBriefingIds] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const [consolidating, setConsolidating] = useState(false)
  const [quickTaskBusyKind, setQuickTaskBusyKind] = useState<'diary' | 'dayplan' | null>(null)
  const [quickTaskDoneKind, setQuickTaskDoneKind] = useState<'diary' | 'dayplan' | null>(null)
  const [quickTaskNotice, setQuickTaskNotice] = useState<string | null>(null)
  const [doneNotice, setDoneNotice] = useState<string | null>(null)
  const [learningResumeNotice, setLearningResumeNotice] = useState<string | null>(null)
  const [errorNotice, setErrorNotice] = useState<string | null>(null)
  const [activeBodyAction, setActiveBodyAction] = useState<BodyAction | null>(null)
  const [bodyFeedback, setBodyFeedback] = useState<BodyActionFeedbackState | null>(null)
  useEffect(() => {
    if (!bodyFeedback) return
    const timer = window.setTimeout(() => { setBodyFeedback(null) }, 7000)
    return () => { window.clearTimeout(timer) }
  }, [bodyFeedback])
  const [completedPromiseIds, setCompletedPromiseIds] = useState<readonly string[]>([])
  const [changeTick, setChangeTick] = useState(0)
  const mountedRef = useRef(true)
  const unmountControllerRef = useRef<AbortController | null>(null)
  const pendingOpRef = useRef(false)
  const mutationSeqRef = useRef(0)
  const heroFetchInFlightRef = useRef(false)
  const budgetHydratedRef = useRef(false)
  const lastHotkeyRef = useRef(DEFAULT_VOICE_HOTKEY)

  useEffect(() => {
    mountedRef.current = true
    const ctrl = new AbortController()
    unmountControllerRef.current = ctrl
    return () => {
      mountedRef.current = false
      ctrl.abort()
      unmountControllerRef.current = null
    }
  }, [])

  const activeSessionId = useMemo<SessionId | undefined>(() => {
    if (sessionId !== undefined && String(sessionId).trim().length > 0) {
      const trimmed = String(sessionId).trim()
      const matched = sessionOptions?.find(opt => opt.id.trim() === trimmed)
      if (matched === undefined || matched.live !== false) {
        return sessionId
      }
    }
    const firstLive = sessionOptions?.find(opt => opt.live === true && opt.id.trim().length > 0)
    return firstLive !== undefined ? (firstLive.id.trim() as SessionId) : undefined
  }, [sessionId, sessionOptions])

  useEffect(() => {
    if (initialSnapshot !== undefined) {
      setSnapshot(initialSnapshot)
      setHeroSettled(true)
      setAutoScheduleOn(initialSnapshot.autoScheduleEnabled)
      if (initialSnapshot.teachingStyle !== undefined) {
        setTeachingStyle(initialSnapshot.teachingStyle)
      }
      if (!budgetHydratedRef.current && actions?.getProactiveBudget === undefined) {
        setBudget(prev => ({ ...prev, vibePreset: initialSnapshot.vibePreset }))
      }
    } else if (actions?.getLifeHeroSnapshot === undefined) {
      setHeroSettled(true)
    }
  }, [initialSnapshot, actions?.getProactiveBudget, actions?.getLifeHeroSnapshot])

  useEffect(() => {
    if (externalCueStatus !== undefined) setCueState(externalCueStatus)
  }, [externalCueStatus])

  useTeachingStyleSync((next) => {
    setTeachingStyle(next)
    setSnapshot(prev => (prev === null ? null : { ...prev, teachingStyle: next }))
  })

  useEffect(() => {
    if (subscribeChanges === undefined) return
    const controller = new AbortController()
    let queued = false
    subscribeChanges(() => {
      if (controller.signal.aborted || queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (controller.signal.aborted || !mountedRef.current) return
        setChangeTick(value => value + 1)
      })
    }, controller.signal)
    return () => {
      controller.abort()
    }
  }, [subscribeChanges])

  useEffect(() => {
    void refreshToken
    void changeTick
    const fetchController = new AbortController()
    const sig = fetchController.signal
    const seqAtStart = mutationSeqRef.current
    const readHero = actions?.getLifeHeroSnapshot
    const readBudget = actions?.getProactiveBudget
    const readCue = actions?.getCueStatus
    const readDigest = actions?.getPetDigest
    const readBriefing = actions?.getDailyBriefing

    if (readHero !== undefined) heroFetchInFlightRef.current = true
    void Promise.allSettled([
      readHero ? readHero(sig, activeSessionId) : Promise.resolve(undefined),
      readBudget ? readBudget(sig, activeSessionId) : Promise.resolve(undefined),
      readCue ? readCue(activeSessionId, sig) : Promise.resolve(undefined),
      readDigest ? readDigest(sig, activeSessionId) : Promise.resolve(undefined),
      readBriefing ? readBriefing(sig, activeSessionId) : Promise.resolve(undefined),
    ]).then(([heroRes, budgetRes, cueRes, digestRes, briefingRes]) => {
      if (sig.aborted || !mountedRef.current) return
      heroFetchInFlightRef.current = false
      setHeroSettled(true)
      const mutationClean = mutationSeqRef.current === seqAtStart
      const canHydrateHero = mutationClean || snapshotRef.current === null
      if (canHydrateHero && heroRes.status === 'fulfilled' && heroRes.value !== undefined) {
        const nextHero = heroRes.value
        setSnapshot(nextHero)
        setAutoScheduleOn(nextHero.autoScheduleEnabled)
        if (nextHero.teachingStyle !== undefined) setTeachingStyle(nextHero.teachingStyle)
        if (!budgetHydratedRef.current && readBudget === undefined) {
          setBudget(prev => ({ ...prev, vibePreset: nextHero.vibePreset }))
        }
      }
      if (mutationClean && budgetRes.status === 'fulfilled' && budgetRes.value !== undefined) {
        const patch = budgetRes.value
        budgetHydratedRef.current = true
        if (typeof patch.voiceHotkey === 'string' && patch.voiceHotkey.trim().length > 0) {
          lastHotkeyRef.current = patch.voiceHotkey.trim()
        }
        setBudget(prev => ({
          ...prev,
          ...patch,
        }))
      }
      if (cueRes.status === 'fulfilled' && cueRes.value !== undefined) setCueState(cueRes.value)
      if (digestRes.status === 'fulfilled' && digestRes.value !== undefined) setRemoteDigest(digestRes.value)
      if (briefingRes.status === 'fulfilled' && briefingRes.value !== undefined) {
        const items = briefingRes.value
        setRemoteBriefing(items)
        setCompletedBriefingIds(prev => prev.filter(id => items.some(entry => entry.id === id)))
      }
    })

    return () => {
      heroFetchInFlightRef.current = false
      fetchController.abort()
    }
  }, [actions, activeSessionId, refreshToken, changeTick])

  const runHeroOp = useCallback(async (work: (signal: AbortSignal) => Promise<void>, isConsolidate = false): Promise<void> => {
    const opController = unmountControllerRef.current
    if (pendingOpRef.current || busy || opController === null || opController.signal.aborted || !mountedRef.current) return
    pendingOpRef.current = true
    mutationSeqRef.current += 1
    setBusy(true)
    if (isConsolidate) setConsolidating(true)
    setErrorNotice(null)
    if (isConsolidate) setDoneNotice(null)
    const isMounted = (): boolean => mountedRef.current
    const isOpAborted = (): boolean => opController.signal.aborted
    try {
      await work(opController.signal)
      mutationSeqRef.current += 1
    } catch (err) {
      if (isMounted() && !isOpAborted()) {
        setErrorNotice(formatFriendlyMemoryError(err, t('digestActionFailed')))
        if (snapshotRef.current === null && !heroFetchInFlightRef.current && actions?.getLifeHeroSnapshot !== undefined) {
          setChangeTick(value => value + 1)
        }
      }
    } finally {
      pendingOpRef.current = false
      if (isMounted()) {
        setBusy(false)
        if (isConsolidate) setConsolidating(false)
      }
    }
  }, [actions?.getLifeHeroSnapshot, busy, t])

  const isFocusSilent = budget.vibePreset === 'focus-silent'
  const effectiveSilent = Boolean(snapshot?.silent ?? current?.silent ?? persona?.silent) || isFocusSilent
  const autoScheduleHydrating = hasAutoScheduler
    && actions.getLifeHeroSnapshot !== undefined
    && !heroSettled
    && snapshot === null
    && initialSnapshot === undefined

  const selectVibe = useCallback((preset: CompanionVibePreset): void => {
    void runHeroOp(async (signal) => {
      let nextPatch: Partial<CompanionProactiveBudget> | void
      if (actions?.setProactiveBudget !== undefined) {
        nextPatch = await actions.setProactiveBudget({ vibePreset: preset }, signal)
      } else if (actions?.setVibePreset !== undefined) {
        await actions.setVibePreset(preset, signal)
      } else if (actions?.setSilent !== undefined && (preset === 'focus-silent' || effectiveSilent)) {
        await actions.setSilent(preset === 'focus-silent', signal)
      }
      if (!mountedRef.current || signal.aborted) return
      mutationSeqRef.current += 1
      budgetHydratedRef.current = true
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        vibePreset: preset,
      }))
      setSnapshot(prev => (prev === null ? null : {
        ...prev,
        vibePreset: preset,
        silent: preset === 'focus-silent',
      }))
      onDataMutated?.()
    })
  }, [actions, effectiveSilent, onDataMutated, runHeroOp])

  const selectTeachingStyle = useCallback((nextStyle: CompanionTeachingStyle): void => {
    void runHeroOp(async (signal) => {
      if (actions?.setTeachingStyle !== undefined) {
        await actions.setTeachingStyle(nextStyle, signal)
      }
      if (!mountedRef.current || signal.aborted) return
      mutationSeqRef.current += 1
      setTeachingStyle(nextStyle)
      setSnapshot(prev => (prev === null ? null : {
        ...prev,
        teachingStyle: nextStyle,
      }))
      dispatchTeachingStyleChanged(nextStyle)
      onDataMutated?.()
    })
  }, [actions, onDataMutated, runHeroOp])

  const updateProactiveBudgetField = useCallback((
    patch: Parameters<NonNullable<CompanionHumanActions['setProactiveBudget']>>[0],
    applyLocal: (nextPatch: Partial<CompanionProactiveBudget> | void) => Partial<CompanionProactiveBudget>,
  ): void => {
    void runHeroOp(async (signal) => {
      const nextPatch = actions?.setProactiveBudget !== undefined
        ? await actions.setProactiveBudget(patch, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      mutationSeqRef.current += 1
      budgetHydratedRef.current = true
      setBudget(prev => ({ ...prev, ...(nextPatch ?? {}), ...applyLocal(nextPatch) }))
      onDataMutated?.()
    })
  }, [actions, onDataMutated, runHeroOp])

  const toggleProactive = useCallback((): void => {
    if (effectiveSilent) return
    const nextEnabled = !budget.enabled
    updateProactiveBudgetField(
      { enabled: nextEnabled, vibePreset: budget.vibePreset },
      nextPatch => ({ enabled: nextPatch?.enabled ?? nextEnabled }),
    )
  }, [budget.enabled, budget.vibePreset, effectiveSilent, updateProactiveBudgetField])

  const toggleVoiceEnabled = useCallback((): void => {
    if (effectiveSilent) return
    const nextVoice = !(budget.voiceEnabled ?? true)
    updateProactiveBudgetField(
      { voiceEnabled: nextVoice },
      nextPatch => ({ voiceEnabled: nextPatch?.voiceEnabled ?? nextVoice }),
    )
  }, [budget.voiceEnabled, effectiveSilent, updateProactiveBudgetField])

  const resolvedHotkey = budget.voiceHotkey === undefined ? DEFAULT_VOICE_HOTKEY : budget.voiceHotkey
  const hotkeyEnabled = resolvedHotkey.trim().length > 0
  const displayHotkey = hotkeyEnabled ? resolvedHotkey.trim() : lastHotkeyRef.current

  const toggleVoiceHotkey = useCallback((): void => {
    const nextHotkey = hotkeyEnabled ? '' : lastHotkeyRef.current
    updateProactiveBudgetField(
      { voiceHotkey: nextHotkey },
      nextPatch => ({ voiceHotkey: nextPatch?.voiceHotkey ?? nextHotkey }),
    )
  }, [hotkeyEnabled, updateProactiveBudgetField])

  const toggleAutoDream = useCallback((): void => {
    const configure = actions?.configureAutoSchedule
    if (!hasAutoScheduler || configure === undefined || autoScheduleHydrating) return
    const nextEnabled = !autoScheduleOn
    void runHeroOp(async (signal) => {
      const saved = await configure(nextEnabled, nextEnabled ? (activeSessionId ?? null) : null, signal)
      if (!mountedRef.current || signal.aborted) return
      setAutoScheduleOn(saved.autoScheduleEnabled)
      setSnapshot(prev => (prev === null ? null : {
        ...prev,
        autoScheduleEnabled: saved.autoScheduleEnabled,
        ...(prev.lifeSchedulerStatus === undefined ? {} : {
          lifeSchedulerStatus: {
            ...prev.lifeSchedulerStatus,
            autoEnabled: saved.autoScheduleEnabled,
            lastSkipReason: saved.autoScheduleEnabled
              ? (prev.lifeSchedulerStatus.lastSkipReason === 'disabled' ? null : prev.lifeSchedulerStatus.lastSkipReason)
              : 'disabled',
          },
        }),
      }))
      setChangeTick(value => value + 1)
      onDataMutated?.()
    })
  }, [actions?.configureAutoSchedule, activeSessionId, autoScheduleHydrating, autoScheduleOn, hasAutoScheduler, onDataMutated, runHeroOp])

  const triggerConsolidateNow = (): void => {
    if (activeSessionId === undefined || actions?.consolidateNow === undefined) return
    const consolidate = actions.consolidateNow
    void runHeroOp(async (signal) => {
      const isActive = () => mountedRef.current && !signal.aborted
      const result = await consolidate(activeSessionId, 'manual', signal)
      if (!isActive()) return
      const hasOutput = result.committed.length > 0 || result.drafts.length > 0
      const skippedWithoutOutput = result.skippedReason !== undefined && !hasOutput
      if (skippedWithoutOutput) {
        if (actions.getCueStatus !== undefined) {
          try {
            const refreshedCue = await actions.getCueStatus(activeSessionId, signal)
            if (!isActive()) return
            setCueState(refreshedCue)
          } catch (error: unknown) {
            if (!signal.aborted) {
              console.warn('[avenlo-memory] cue refresh after skip failed:', error instanceof Error ? error.message : String(error))
            }
          }
        }
        const reasonText = formatConsolidationSkippedReason(t, result.skippedReason ?? '')
        setDoneNotice(t('heroConsolidateSkippedHint', { reason: reasonText }))
      } else {
        setCueState(prev => (prev === undefined ? { count: 0, shouldPrompt: false } : { ...prev, count: 0, shouldPrompt: false }))
        setDoneNotice(t('heroConsolidateDoneHint', {
          committed: result.committed.length,
          drafts: result.drafts.length,
        }))
      }
      onDataMutated?.()
    }, true)
  }

  const triggerBodyAction = useCallback((action: BodyAction): void => {
    const actBody = actions?.actBody
    if (actBody === undefined) return
    void runHeroOp(async (signal) => {
      setActiveBodyAction(action)
      setBodyFeedback(null)
      try {
        const raw: unknown = await actBody(action, localDay(), signal)
        if (!mountedRef.current || signal.aborted) return
        const outcome = parseBodyActionOutcome(raw)
        setBodyFeedback(outcome === undefined ? { kind: 'void', action } : { kind: 'outcome', outcome })
        onDataMutated?.()
      } finally {
        if (mountedRef.current) setActiveBodyAction(null)
      }
    })
  }, [actions?.actBody, onDataMutated, runHeroOp])

  const handleBodyActionClick = useCallback((event: React.MouseEvent<HTMLButtonElement>): void => {
    const action = event.currentTarget.dataset.action as BodyAction | undefined
    if (action !== undefined) triggerBodyAction(action)
  }, [triggerBodyAction])

  const triggerQuickTask = useCallback((kind: 'diary' | 'dayplan'): void => {
    const silentGen = actions?.generateSilently
    if (silentGen === undefined) return
    void runHeroOp(async (signal) => {
      setQuickTaskBusyKind(kind)
      setQuickTaskDoneKind(null)
      setQuickTaskNotice(null)
      try {
        await silentGen(kind, localDay(), signal)
        if (!mountedRef.current || signal.aborted) return
        setQuickTaskDoneKind(kind)
        setQuickTaskNotice(t(kind === 'diary' ? 'heroWriteDiaryDone' : 'heroPlanTodayDone'))
        setChangeTick(value => value + 1)
        onDataMutated?.()
      } finally {
        if (mountedRef.current) setQuickTaskBusyKind(null)
      }
    })
  }, [actions?.generateSilently, onDataMutated, runHeroOp, t])

  const handleWriteDiary = useCallback(() => { triggerQuickTask('diary') }, [triggerQuickTask])
  const handlePlanToday = useCallback(() => { triggerQuickTask('dayplan') }, [triggerQuickTask])

  useEffect(() => {
    setCompletedPromiseIds((prev) => {
      if (prev.length === 0) return prev
      const duePromises = snapshot?.ambientNow.duePromises ?? []
      const next = prev.filter(id => duePromises.some(
        promise => promise.id === id || `promise-${promise.id}` === id,
      ))
      return next.length === prev.length ? prev : next
    })
  }, [snapshot])

  const markPromiseDone = (item: CompanionPetDigestItem): void => {
    const applyLife = actions?.applyLife
    const matchedDue = snapshot?.ambientNow.duePromises.find(
      promise => promise.id === item.id || `promise-${promise.id}` === item.id,
    )
    if (applyLife === undefined || matchedDue === undefined || completedPromiseIds.includes(item.id)) return
    const promiseId = matchedDue.id
    void runHeroOp(async (signal) => {
      await applyLife({ kind: 'promise-status', id: promiseId, status: 'done' }, signal)
      if (!mountedRef.current || signal.aborted) return
      setCompletedPromiseIds(prev => (prev.includes(item.id) ? prev : [...prev, item.id]))
      onDataMutated?.()
    })
  }

  const visibleBriefingItems = useMemo<readonly CompanionDailyBriefingItem[]>(() => {
    const source = dailyBriefing ?? remoteBriefing ?? []
    return source
      .filter(item => !completedBriefingIds.includes(item.id))
      .slice(0, 4)
  }, [dailyBriefing, remoteBriefing, completedBriefingIds])

  const canCompleteBriefingItem = (item: CompanionDailyBriefingItem): boolean => {
    if (item.source === 'pet-todo') {
      return todoActions !== undefined && item.rawId !== undefined && item.updatedAt !== undefined
    }
    if (item.source === 'companion-promise') {
      return actions?.applyLife !== undefined && item.rawId !== undefined
    }
    return false
  }

  const completeBriefingItem = (item: CompanionDailyBriefingItem): void => {
    if (!canCompleteBriefingItem(item) || completedBriefingIds.includes(item.id)) return
    void runHeroOp(async (signal) => {
      if (item.source === 'pet-todo' && todoActions !== undefined && item.rawId !== undefined && item.updatedAt !== undefined) {
        await todoActions.update(item.rawId, { done: true }, item.updatedAt, signal)
      } else if (item.source === 'companion-promise' && actions?.applyLife !== undefined && item.rawId !== undefined) {
        await actions.applyLife({ kind: 'promise-status', id: item.rawId, status: 'done' }, signal)
      } else {
        return
      }
      if (!mountedRef.current || signal.aborted) return
      setCompletedBriefingIds(prev => (prev.includes(item.id) ? prev : [...prev, item.id]))
      setDoneNotice(t('briefingCompletedToast'))
      onDataMutated?.()
    })
  }

  const openLifestyle = (target: CompanionLifestyleTab): (() => void) | undefined => {
    if (onOpenLifestyleTab !== undefined) return () => { onOpenLifestyleTab(target) }
    return onOpenLifestyle
  }

  const jumpForBriefingItem = (item: CompanionDailyBriefingItem): { readonly label: string; readonly onClick: () => void } | undefined => {
    if (item.source === 'pet-todo' && onOpenTodos !== undefined) return { label: t('briefingOpenTodos'), onClick: onOpenTodos }
    if (item.source === 'companion-promise') {
      const openLife = openLifestyle('life')
      if (openLife !== undefined) return { label: t('briefingOpenLifestyle'), onClick: openLife }
      if (onOpenTodos !== undefined) return { label: t('briefingOpenTodos'), onClick: onOpenTodos }
    }
    if (item.source === 'memory-promise' && onOpenMemory !== undefined) return { label: t('briefingOpenMemory'), onClick: onOpenMemory }
    return undefined
  }

  const companionNameVal = (snapshot?.name ?? persona?.name ?? '').trim() || t('capsuleCompanionDefault')
  const rawMood = (snapshot?.moodLabel ?? (current?.moodEnabled === false ? '' : current?.mood.label) ?? '').trim()
  const feedback = actions?.actBody ? bodyFeedback : null
  const feedbackHasMood = feedback?.kind === 'outcome' && feedback.outcome.moodLabelAfter.trim().length > 0
  const moodVal = effectiveSilent
    ? t('capsuleMoodSilent')
    : rawMood.length > 0
      ? rawMood
      : t('capsuleMoodFallback')

  const mindItems = useMemo<readonly CompanionPetDigestItem[]>(() => {
    const explicit = petDigest ?? remoteDigest
    if (explicit !== null) return explicit.slice(0, 3)
    return deriveFallbackDigest(approvedMemories, recentNotes, snapshot)
  }, [petDigest, remoteDigest, approvedMemories, recentNotes, snapshot])

  const rel = snapshot?.relationship
  const stageId: CompanionRelationshipStageId = rel?.stageId ?? 'acquaintance'
  const stageName = (rel?.stageLabel ?? '').trim() || t(STAGE_KEYS[stageId])
  const progressPct = clampPercent(rel?.progressPercent ?? 12)
  const companionDays = Math.max(1, Math.trunc(rel?.companionDays ?? 1))
  const pendingCompletedInMind = mindItems.filter(
    item => item.kind === 'promise' && completedPromiseIds.includes(item.id),
  ).length
  const promisesKept = Math.max(0, Math.trunc(rel?.promisesKept ?? 0)) + pendingCompletedInMind
  const nextStageName = rel?.nextStageLabel?.trim()
  const milestones = rel?.milestones ?? []
  const visibleMilestones = useMemo(() => {
    if (milestones.length === 0) return []
    const achieved = milestones.filter(item => item.achieved)
    const pending = milestones.filter(item => !item.achieved)
    return [...achieved, ...pending].slice(0, 4)
  }, [milestones])

  const rawVitals = snapshot?.vitals ?? current?.vitals?.current
  const satietyPct = vitalReservePercent(rawVitals?.hunger ?? 0.25)
  const hydrationPct = vitalReservePercent(rawVitals?.thirst ?? 0.2)
  const energyPct = vitalReservePercent(rawVitals?.sleepiness ?? 0.2)

  const ambientNow = snapshot?.ambientNow
  const readDay = actions?.getLifeHeroSnapshot
  useEffect(() => {
    if (!ambientNow || !readDay) return
    const controller = new AbortController()
    const { signal } = controller
    const now = new Date()
    const minute = now.getHours() * 60 + now.getMinutes()
    // An idle interval can end before the hour if the next planned activity starts sooner.
    const end = planMinute(ambientNow.end, true)
    let boundary = end !== null && end > minute ? end : 1440
    for (const item of ambientNow.timeline) {
      const start = planMinute(item.start, false)
      if (start !== null && start > minute) boundary = Math.min(boundary, start)
    }
    const deadline = new Date(now).setHours(0, boundary, 0, 0)
    let timer: number
    const refresh = async () => {
      try {
        const next = await readDay(signal, activeSessionId)
        if (signal.aborted) return
        setSnapshot(previous => previous?.ambientNow === ambientNow
          ? { ...previous, ambientNow: next.ambientNow }
          : previous)
      } catch (error) {
        if (signal.aborted) return
        console.warn('[avenlo-memory] Failed to refresh current activity', error instanceof Error ? error.name : 'unknown')
        timer = window.setTimeout(refresh, 60_000)
      }
    }
    timer = window.setTimeout(refresh, Math.max(1, deadline - now.getTime()))
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [ambientNow, readDay, activeSessionId])
  const hasTodayPlan = ambientNow?.timeline.some(slot => slot.kind === 'plan')
  const ambientLine = stripSimulatedPrefix(ambientNow?.summary ?? '') || t('heroAmbientFallback')
  const [ambientHead, ...ambientTail] = ambientLine.split(/\s*·\s*/u)

  const [expiryNowMs, setExpiryNowMs] = useState<number>(() => Date.now())
  const recentMoment = snapshot?.recentPetMoment
  useEffect(() => {
    const expiresAt = recentMoment?.expiresAt
    if (expiresAt === undefined || !Number.isFinite(expiresAt)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = (): void => {
      const now = Date.now()
      setExpiryNowMs(now)
      const remaining = expiresAt - now
      if (remaining <= 0) return
      timer = setTimeout(arm, Math.min(remaining, 2_147_483_647))
    }
    arm()
    return () => { if (timer !== undefined) clearTimeout(timer) }
  }, [recentMoment?.at, recentMoment?.expiresAt, recentMoment?.summary])

  const nowMs = Math.max(expiryNowMs, Date.now())
  const activePetMoment = recentMoment !== undefined
    && recentMoment.summary.trim().length > 0
    && (!Number.isFinite(recentMoment.expiresAt) || recentMoment.expiresAt > nowMs)
    ? recentMoment
    : undefined

  const recentReaction = activePetMoment && stripSimulatedPrefix(activePetMoment.summary)
  const visibleRhythm = useMemo(() => {
    const timeline = (ambientNow?.timeline ?? [])
      .map(slot => ({ ...slot, cleanTitle: stripSimulatedPrefix(slot.title) }))
      .filter(slot => slot.cleanTitle.length > 0)
    if (timeline.length === 0) return []
    const activeIndex = timeline.findIndex(item => item.active)
    if (activeIndex < 0) return timeline.slice(0, 4)
    const startIdx = Math.max(0, Math.min(activeIndex - 1, Math.max(0, timeline.length - 4)))
    return timeline.slice(startIdx, startIdx + 4)
  }, [ambientNow?.timeline])

  const identityMeta = promisesKept > 0
    ? t('heroIdentityMetaWithPromises', { stage: stageName, days: companionDays, count: promisesKept })
    : t('heroIdentityMeta', { stage: stageName, days: companionDays })

  const cueCount = cueState?.count ?? 0
  const diaryHour = snapshot?.diaryHour ?? 23
  const effectiveAutoScheduleOn = hasAutoScheduler && !autoScheduleHydrating && autoScheduleOn
  const canConsolidate = !busy && activeSessionId !== undefined && actions?.consolidateNow !== undefined
  const displayVibePreset: CompanionVibePreset = effectiveSilent ? 'focus-silent' : budget.vibePreset
  const proactiveChecked = !effectiveSilent && budget.enabled
  const voiceChecked = !effectiveSilent && (budget.voiceEnabled ?? true)
  const diaryLocale = detectDiaryLocale(t('close'))
  const resolvedMoodReason = (moodReason ?? (current?.moodEnabled === false ? '' : current?.mood.reason) ?? '').trim()
  const openLifeTab = useMemo(() => (
    onOpenLifestyleTab !== undefined ? () => { onOpenLifestyleTab('life') } : onOpenLifestyle
  ), [onOpenLifestyle, onOpenLifestyleTab])
  const openScheduleTab = useMemo(() => (
    onOpenLifestyleTab !== undefined ? () => { onOpenLifestyleTab('schedule') } : onOpenLifestyle
  ), [onOpenLifestyle, onOpenLifestyleTab])

  const resolveLearningTargetSession = (item: CompanionLearningHighlight): SessionId | undefined => {
    const rawItemSession = typeof item.sessionId === 'string' ? item.sessionId.trim() : ''
    if (rawItemSession.length > 0) return rawItemSession as SessionId
    return activeSessionId
  }

  const buildLearningResumeDraft = (item: CompanionLearningHighlight): string => {
    const base = t(LEARNING_DRAFT_KEYS[item.kind], { topic: item.topic })
    const contextParts: string[] = []
    if (item.sourceDoc !== undefined && item.sourceDoc.path.trim().length > 0) {
      const docFile = extractAnchorFileName(item.sourceDoc.path)
      contextParts.push(
        item.sourceDoc.page !== undefined
          ? t('heroLearningContextDocPage', { file: docFile, page: item.sourceDoc.page })
          : t('heroLearningContextDoc', { file: docFile }),
      )
    }
    if (typeof item.graphFilePath === 'string' && item.graphFilePath.trim().length > 0) {
      contextParts.push(t('heroLearningContextGraph', { file: extractAnchorFileName(item.graphFilePath) }))
    }
    if (contextParts.length === 0) return base
    return `${base}${t('heroLearningContextSuffix', { context: contextParts.join('，') })}`
  }

  const triggerLearningResume = (item: CompanionLearningHighlight): void => {
    const targetSessionId = resolveLearningTargetSession(item)
    if (targetSessionId === undefined || actions?.prefillSessionDraft === undefined) return
    const applyNotice = (applied: boolean): void => {
      if (!mountedRef.current) return
      setLearningResumeNotice(applied
        ? t('heroLearningResumedHint', { topic: item.topic })
        : t('heroLearningResumeUnavailable'))
    }
    resolveSessionPrefillResult(
      actions.prefillSessionDraft(targetSessionId, buildLearningResumeDraft(item)),
      applyNotice,
      () => { applyNotice(false) },
    )
  }

  return (
    <section className={css.lifeHero} aria-label={t('heroDashboardTitle')} data-avenlo-life-hero="">
      <div className={css.today}>
        <header className={css.identityHeader}>
          {actions?.readCompanionClip && <CompanionPortrait read={actions.readCompanionClip} />}
          <div className={css.statusLine} data-state={effectiveSilent ? 'silent' : 'alive'}
            data-has-moment={recentReaction ? 'true' : undefined}>
            <div className={css.nameRow}>
              <h2 className={css.companionHeading}>{companionNameVal}</h2>
              {(effectiveSilent || !feedbackHasMood) && <span className={css.mood}>{moodVal}</span>}
            </div>
            <p className={css.activity}>{ambientHead}{withOccurrenceKeys(ambientTail.filter(Boolean), seg => seg).map(({ item, key }) => (
              <Fragment key={key}> <span className={css.ambientSeg}>· {item}</span></Fragment>
            ))}</p>
            {feedback ? <BodyActionFeedback feedback={feedback} t={t} className={css.heroActionFeedback} /> : <>
              {recentReaction && recentReaction !== ambientLine && <p className={css.recentReaction}>{recentReaction}</p>}
              {!effectiveSilent && resolvedMoodReason && resolvedMoodReason !== recentReaction && resolvedMoodReason !== ambientLine && (
                <p className={css.moodReasonLine} data-avenlo-mood-reason="">{resolvedMoodReason}</p>
              )}
            </>}
          </div>
          {actions?.actBody !== undefined && (
            <fieldset className={css.heroActionButtons} aria-label={t('lifeBodyActions')}>
              {([['comfort', 'lifeComfort'], ['annoy', 'lifeAnnoy'], ['calm', 'lifeCalm']] as const).map(([action, labelKey]) => (
                <Button key={action} variant="ghost" className={css.heroActionBtn} data-action={action}
                  aria-busy={activeBodyAction === action || undefined}
                  disabled={busy} onClick={handleBodyActionClick}>
                  {renderActionGlyph(action)}
                  {t(labelKey)}
                </Button>
              ))}
            </fieldset>
          )}
        </header>
        {quickTaskDoneKind !== null && quickTaskNotice !== null && (
          <span className={css.consolidateNote} role="status">
            {quickTaskNotice}
            {(quickTaskDoneKind === 'diary' ? openLifeTab : openScheduleTab) !== undefined && (
              <button type="button" className={css.heroInlineLinkBtn}
                onClick={quickTaskDoneKind === 'diary' ? openLifeTab : openScheduleTab}>
                {t(quickTaskDoneKind === 'diary' ? 'viewDiary' : 'heroViewLifestyle')}
              </button>
            )}
          </span>
        )}

        {(visibleBriefingItems.length > 0 || (dueStudyReviewCount > 0 && onOpenStudyReview !== undefined)) && (
          <div className={css.briefingCluster}>
            {visibleBriefingItems.length > 0 && (
              <section className={css.briefingCard} aria-label={t('briefingTitle')} data-avenlo-daily-briefing="">
                <div className={css.briefingHeader}>
                  <div className={css.briefingTitleGroup}>
                    <span className={css.briefingHeading}>{t('briefingTitle')}</span>
                    <span className={css.briefingCountBadge}>
                      {t('briefingCount', { count: visibleBriefingItems.length })}
                    </span>
                  </div>
                  {onOpenTodos !== undefined && !visibleBriefingItems.some(item => jumpForBriefingItem(item)?.onClick === onOpenTodos) && (
                    <button type="button" className={css.heroInlineLinkBtn} onClick={onOpenTodos}>
                      {t('briefingOpenTodos')}
                    </button>
                  )}
                </div>
                <ul className={css.briefingList}>
                  {visibleBriefingItems.map((item) => {
                    const completable = canCompleteBriefingItem(item)
                    const jumpTarget = jumpForBriefingItem(item)
                    const urgent = item.triggerCue === 'overdue' || item.triggerCue === 'due-soon'
                    return (
                      <li key={item.id} className={css.briefingRow} data-source={item.source} data-cue={item.triggerCue}>
                        {completable && (
                          <button
                            type="button"
                            className={css.briefingCheckBtn}
                            aria-label={t('briefingCompleteAria', { text: item.text })}
                            title={t('briefingCompleteAction')}
                            disabled={busy}
                            onClick={() => { completeBriefingItem(item) }}
                          >
                            <span className={css.briefingCheckRing} aria-hidden="true" />
                          </button>
                        )}
                        <span className={css.briefingSourceTag}>{t(BRIEFING_SOURCE_KEYS[item.source])}</span>
                        <span className={css.briefingText}>{item.text}</span>
                        <span className={css.briefingCuePill} data-urgent={urgent ? 'true' : undefined}>
                          {t(BRIEFING_CUE_KEYS[item.triggerCue])}
                        </span>
                        {jumpTarget !== undefined && (
                          <button
                            type="button"
                            className={css.briefingJumpBtn}
                            aria-label={t('briefingJumpAria', { text: item.text })}
                            onClick={jumpTarget.onClick}
                          >
                            {jumpTarget.label}
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            )}
            {dueStudyReviewCount > 0 && onOpenStudyReview !== undefined && (
              <div className={css.studyReviewStrip} data-avenlo-hero-study-review="">
                <div className={css.studyReviewCopy}>
                  <span className={css.studyReviewTitle}>
                    {t('studyReviewEntryBtn', { count: dueStudyReviewCount })}
                  </span>
                  <span className={css.studyReviewHint}>{t('studyReviewEntryHint')}</span>
                </div>
                <button
                  type="button"
                  className={css.studyReviewActionBtn}
                  disabled={busy}
                  onClick={onOpenStudyReview}
                >
                  {t('studyReviewStartBtn')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className={css.details} data-expanded={detail !== null ? 'true' : 'false'}>
        {(snapshot || openLifeTab || actions?.generateSilently) && (
          <AnimatedDisclosure label={t('heroDiaryLabel')} {...disclosure('diary')}>
            {detail === 'diary' && (
              <CompanionLatestDiaryCard
                locale={diaryLocale}
                snapshotLoaded={snapshot !== null}
                diaryCount={snapshot?.diaryCount ?? 0}
                latestDiary={snapshot?.latestDiary}
                schedulerStatus={snapshot?.lifeSchedulerStatus}
                canGenerate={actions?.generateSilently !== undefined}
                generatingDiary={quickTaskBusyKind === 'diary'}
                writeLabel={t(quickTaskBusyKind === 'diary' ? 'heroWriteDiaryBusy' : 'heroWriteDiaryBtn')}
                busy={busy}
                onWriteDiary={handleWriteDiary}
                onOpenLife={openLifeTab}
              />
            )}
          </AnimatedDisclosure>
        )}
        {(visibleRhythm.length > 0 || openScheduleTab || actions?.generateSilently) && (
          <AnimatedDisclosure label={t('heroRhythmHeading')} {...disclosure('dayplan')}>
            {detail === 'dayplan' && (
              <section aria-label={t('heroRhythmHeading')} className={css.rhythmStrip} data-avenlo-rhythm-strip="">
                {visibleRhythm.length > 0 ? (
                  <ul className={css.rhythmList}>
                    {withOccurrenceKeys(
                      visibleRhythm,
                      slot => JSON.stringify([slot.start, slot.end, slot.kind, slot.title]),
                    ).map(({ item: slot, key }) => (
                      <li key={key} className={css.rhythmSlot}
                        aria-current={slot.active ? 'time' : undefined}>
                        <span className={css.rhythmTime}>{slot.start}–{slot.end}</span>
                        <span>{slot.cleanTitle}</span>
                        {slot.active && <span className={css.rhythmNowTag}>{t('heroRhythmNow')}</span>}
                      </li>
                    ))}
                  </ul>
                ) : heroSettled && snapshot && <p className={css.mindEmpty}>{t('lifeDayplanEmpty')}</p>}
                <div className={css.rhythmHeader}>
                  {openScheduleTab && <Button size="sm" variant="ghost" onClick={openScheduleTab}>
                    {t('heroRhythmOpenSchedule')}
                  </Button>}
                  {actions?.generateSilently && (
                    <Button size="sm" variant="outline" icon={<IconClockOutlineRegular size={16} />} disabled={busy}
                      onClick={handlePlanToday}>
                      {t(quickTaskBusyKind === 'dayplan' ? 'heroPlanTodayBusy' : hasTodayPlan ? 'lifeReplanToday' : 'heroPlanTodayBtn')}
                    </Button>
                  )}
                </div>
              </section>
            )}
          </AnimatedDisclosure>
        )}
        <div className={css.growthDetails} data-avenlo-growth-details="">
          <AnimatedDisclosure
            label={t('heroGrowthProgressSummary')}
            {...disclosure('today')}
            contentClassName={css.growthBody ?? ''}
          >
            {rel && <p className={css.identityMeta} data-stage={stageId}>{identityMeta}</p>}
            <div className={css.vitalsCompact}>
              <Meter vital="satiety" label={t('heroVitalSatiety')} value={satietyPct} percent />
              <Meter vital="hydration" label={t('heroVitalHydration')} value={hydrationPct} percent />
              <Meter vital="energy" label={t('heroVitalEnergy')} value={energyPct} percent />
            </div>

            <div className={css.arcBox}>
              <div className={css.arcMeta}>
                <span>
                  {nextStageName !== undefined && nextStageName.length > 0
                    ? t('heroStageNext', { next: nextStageName, percent: progressPct })
                    : t('heroStageProgress', { percent: progressPct })}
                </span>
              </div>
              <div className={css.arcTrack}>
                <progress
                  className={css.srProgress}
                  max={100}
                  value={progressPct}
                  aria-label={t('heroRelationshipProgressAria')}
                />
                <span
                  className={css.arcFill}
                  style={{ transform: `scaleX(${progressPct / 100})` }}
                  aria-hidden="true"
                />
              </div>
            </div>

            {visibleMilestones.length > 0 && (
              <ul className={css.milestoneStrip} aria-label={t('heroMilestonesAria')}>
                {visibleMilestones.map(milestone => (
                  <li
                    key={milestone.id}
                    className={css.milestoneChip}
                    data-achieved={milestone.achieved ? 'true' : 'false'}
                    title={milestone.detail}
                  >
                    {milestone.achieved && <span aria-hidden="true">✓</span>}
                    <span>{milestone.title}</span>
                  </li>
                ))}
              </ul>
            )}
          </AnimatedDisclosure>
        </div>

        <AnimatedDisclosure label={t('heroUpdates')} {...disclosure('updates')}>
          {mindItems.length === 0 ? (
            <div className={css.mindCompactRow} data-avenlo-mind-empty="">
              <div className={css.mindCompactCopy}>
                {cueCount > 0 && (
                  <span className={css.cueBadge}>{t('capsuleCueBadge', { count: cueCount })}</span>
                )}
                <span className={css.mindEmpty}>{t('heroMindEmpty')}</span>
                {doneNotice !== null && <span className={css.consolidateNote}>{doneNotice}</span>}
              </div>
              <button
                type="button"
                className={css.consolidateBtn}
                disabled={!canConsolidate}
                title={activeSessionId === undefined ? t('heroConsolidateNeedSession') : undefined}
                onClick={triggerConsolidateNow}
              >
                {t(consolidating ? 'capsuleConsolidatingBtn' : 'heroConsolidateCompactBtn')}
              </button>
            </div>
          ) : (
            <div className={css.mindSection} data-avenlo-mind-list="">
              <div className={css.mindHeader}>
                <div className={css.mindTitleGroup}>
                  <h3 className={css.mindTitle}>{t('heroMindHeading')}</h3>
                  {cueCount > 0 && (
                    <span className={css.cueBadge}>{t('capsuleCueBadge', { count: cueCount })}</span>
                  )}
                </div>
                <button
                  type="button"
                  className={css.consolidateBtn}
                  disabled={!canConsolidate}
                  title={activeSessionId === undefined ? t('heroConsolidateNeedSession') : undefined}
                  onClick={triggerConsolidateNow}
                >
                  {t(consolidating ? 'capsuleConsolidatingBtn' : 'heroConsolidateNowBtn')}
                </button>
              </div>
              <ul className={css.mindList}>
                {mindItems.map((item) => {
                  const isPromise = item.kind === 'promise'
                  const isDone = isPromise && completedPromiseIds.includes(item.id)
                  const canCompletePromise = isPromise
                    && actions?.applyLife !== undefined
                    && (snapshot?.ambientNow.duePromises.some(
                      promise => promise.id === item.id || `promise-${promise.id}` === item.id,
                    ) ?? false)
                  return (
                    <li key={item.id} className={css.mindItem}>
                      <span className={css.mindKind}>{t(DIGEST_KIND_KEYS[item.kind])}</span>
                      <span className={css.mindBody}>{item.summary || item.text}</span>
                      {canCompletePromise && (isDone
                        ? <span className={css.mindPromiseDone}>{t('lifeDone')}</span>
                        : (
                          <button
                            type="button"
                            className={css.mindPromiseBtn}
                            disabled={busy}
                            onClick={() => { markPromiseDone(item) }}
                          >
                            {t('lifeMarkDone')}
                          </button>
                        ))}
                    </li>
                  )
                })}
              </ul>
              {doneNotice !== null && <p className={css.consolidateNote}>{doneNotice}</p>}
            </div>
          )}

          {(snapshot?.recentLearningHighlights?.length ?? 0) > 0 && (
            <div className={css.learningHighlightSection} data-avenlo-learning-highlights="">
              <h3 className={css.mindTitle}>{t('heroLearningHighlightsHeading')}</h3>
              <ul className={css.learningHighlightList}>
                {withOccurrenceKeys(
                  snapshot?.recentLearningHighlights ?? [],
                  item => JSON.stringify([item.topic, item.at]),
                ).map(({ item, key }) => {
                  const targetSessionId = resolveLearningTargetSession(item)
                  const canResumeItem = targetSessionId !== undefined && actions?.prefillSessionDraft !== undefined
                  return (
                    <li key={key} className={css.learningHighlightItem}>
                      <button
                        type="button"
                        className={css.learningHighlightBtn}
                        data-kind={item.kind}
                        disabled={!canResumeItem}
                        title={canResumeItem
                          ? t('heroLearningResumeHint', { topic: item.topic })
                          : t('heroLearningNeedSession')}
                        onClick={() => { triggerLearningResume(item) }}
                      >
                        <span className={css.learningHighlightKind}>{t(LEARNING_KIND_KEYS[item.kind])}</span>
                        <span>{item.title && !item.topic.includes(item.title) ? `${item.title} · ${item.topic}` : item.topic}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
              {learningResumeNotice !== null && (
                <p className={css.consolidateNote} role="status">{learningResumeNotice}</p>
              )}
            </div>
          )}
        </AnimatedDisclosure>

        <AnimatedDisclosure label={t('heroPreferences')} {...disclosure('preferences')}>
          <section className={css.settingList} aria-label={t('heroControlStripAria')}>
            <div className={css.settingRow}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>{t('heroVibeLabel')}</span>
                <small className={css.vibeHint} data-avenlo-vibe-desc="">{t(VIBE_DESC_KEYS[displayVibePreset])}</small>
              </div>
              <CompanionSegmentedFieldset
                t={t}
                ariaLabel={t('capsuleVibeGroup')}
                value={displayVibePreset}
                options={VIBE_OPTIONS}
                disabled={busy}
                fieldsetClassName={css.vibeGroup}
                optionClassName={css.vibeOption}
                onSelect={selectVibe}
              />
            </div>

            <div className={css.settingRow}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>{t('heroTeachingStyleLabel')}</span>
                <small className={css.vibeHint} data-avenlo-teaching-desc="">{t(TEACHING_STYLE_DESC_KEYS[teachingStyle])}</small>
              </div>
              <CompanionSegmentedFieldset
                t={t}
                ariaLabel={t('heroTeachingStyleGroup')}
                value={teachingStyle}
                options={TEACHING_STYLE_OPTIONS}
                disabled={busy}
                fieldsetClassName={css.vibeGroup}
                optionClassName={css.vibeOption}
                dataAttr={{ 'data-avenlo-teaching-style-group': '' }}
                onSelect={selectTeachingStyle}
              />
            </div>

            {([
              { labelKey: 'capsuleProactiveToggle', hintKey: 'capsuleProactiveHint', checked: proactiveChecked, onChange: toggleProactive },
              { labelKey: 'capsuleVoiceToggle', hintKey: 'capsuleVoiceHint', checked: voiceChecked, onChange: toggleVoiceEnabled },
            ] as const).map(item => (
              <div key={item.labelKey} className={css.settingRowToggle}>
                <div className={css.settingCopy}>
                  <span className={css.settingName}>{t(item.labelKey)}</span>
                  <small className={css.settingSub}>{t(item.hintKey)}</small>
                </div>
                <Switch
                  label={t(item.labelKey)}
                  checked={item.checked}
                  disabled={busy || effectiveSilent}
                  onChange={item.onChange}
                />
              </div>
            ))}

            <div className={css.settingRowToggle}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>
                  {t('heroVoiceHotkeyTitle')}
                </span>
                <small className={css.settingSub}>{t('heroVoiceHotkeyHint')}</small>
              </div>
              <div className={css.hotkeyAction}>
                <kbd className={css.hotkeyKbd} data-enabled={hotkeyEnabled ? 'true' : 'false'}>
                  {displayHotkey}
                </kbd>
                <Switch
                  label={t('heroVoiceHotkeyTitle')}
                  checked={hotkeyEnabled}
                  disabled={busy}
                  onChange={toggleVoiceHotkey}
                />
              </div>
            </div>

            <div className={css.settingRowToggle} data-hydrating={autoScheduleHydrating ? 'true' : undefined}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>
                  {t(hasAutoScheduler ? 'heroAutoDreamToggle' : 'heroAutoDreamUnavailableTitle')}
                </span>
                <small className={css.settingSub}>
                  {!hasAutoScheduler
                    ? t('heroAutoDreamUnavailableHint')
                    : autoScheduleHydrating
                      ? translateDiary(diaryLocale, 'schedulerSyncing')
                      : effectiveAutoScheduleOn
                        ? t('heroAutoDreamHint', { hour: diaryHour })
                        : t('heroAutoDreamOffHint')}
                </small>
                {hasAutoScheduler && !autoScheduleHydrating && snapshot?.lifeSchedulerStatus !== undefined && (
                  <div className={css.schedulerStatusRow}>
                    <SchedulerStatusReadout status={snapshot.lifeSchedulerStatus} locale={diaryLocale} />
                  </div>
                )}
              </div>
              <Switch
                label={t(hasAutoScheduler ? 'heroAutoDreamToggle' : 'heroAutoDreamUnavailableTitle')}
                checked={effectiveAutoScheduleOn}
                disabled={busy || !hasAutoScheduler || autoScheduleHydrating}
                title={!hasAutoScheduler
                  ? t('heroAutoDreamUnavailableHint')
                  : autoScheduleHydrating
                    ? translateDiary(diaryLocale, 'schedulerSyncing')
                    : undefined}
                onChange={toggleAutoDream}
              />
            </div>
          </section>
        </AnimatedDisclosure>
      </div>

      {errorNotice !== null && (
        <div className={css.errorNotice} role="alert">
          <span>{errorNotice}</span>
          <button type="button" className={css.errorDismissBtn} onClick={() => { setErrorNotice(null) }}>
            {t('close')}
          </button>
        </div>
      )}
    </section>
  )
}
