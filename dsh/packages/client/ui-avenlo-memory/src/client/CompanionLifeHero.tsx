/** Companion identity, daily briefing and on-demand details. */
import type React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { BodyAction, CompanionSnapshot, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import { needsSensitiveConfirmation } from '@deepseek-ai/dsh-avenlo-memory/confirmation-policy'
import type { MemoryRecord, RecentNote } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { BodyActionFeedback, type BodyActionFeedbackState } from './BodyActionFeedback.tsx'
import {
  COMPANION_TEACHING_STYLE_CHANGED_EVENT,
  type CompanionProactiveBudget,
  type CompanionVibePreset,
} from './CompanionCapsule.tsx'
import { formatConsolidationSkippedReason, type MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import type { MemoryKey, NS } from './locales.ts'
import type {
  CompanionDailyBriefingCue,
  CompanionDailyBriefingItem,
  CompanionDailyBriefingSource,
  CompanionHumanActions,
  CompanionLearningHighlight,
  CompanionLifeHeroSnapshot,
  CompanionPetDigestItem,
  CompanionRelationshipStageId,
  CompanionRootSessionOption,
  CompanionTeachingStyle,
  MemoryChangeSubscription,
  PersonalTodoActions,
} from './types.ts'
import { emotionTone, physicalVitalTone, vitalReservePercent } from './lifestyle-helpers.ts'
import { formatFriendlyMemoryError } from './ui-helpers.ts'
import css from './CompanionLifeHero.module.css'
import lifeCss from './LifestylePanels.module.css'

const DEFAULT_VOICE_HOTKEY = 'Alt+Space'

/** Browser event synchronized bidirectionally with explanation cards when the companion teaching style changes. */
export { COMPANION_TEACHING_STYLE_CHANGED_EVENT }

function extractAnchorFileName(rawPath: string): string {
  const parts = rawPath.trim().split(/[/\\]+/u).filter(part => part.length > 0)
  return parts.at(-1) ?? rawPath.trim()
}

function isCompanionTeachingStyle(value: unknown): value is CompanionTeachingStyle {
  return value === 'balanced'
    || value === 'analogy-first'
    || value === 'hands-on-lab'
    || value === 'concise-direct'
}

const VIBE_ITEMS: readonly { readonly preset: CompanionVibePreset; readonly key: MemoryKey }[] = [
  { preset: 'focus-silent', key: 'capsuleVibeFocusSilent' },
  { preset: 'quiet-companion', key: 'capsuleVibeQuietCompanion' },
  { preset: 'normal-buddy', key: 'capsuleVibeNormalBuddy' },
  { preset: 'chatty-clingy', key: 'capsuleVibeChattyClingy' },
]

const VIBE_DESC_KEYS: Readonly<Record<CompanionVibePreset, MemoryKey>> = {
  'focus-silent': 'capsuleVibeDescFocusSilent',
  'quiet-companion': 'capsuleVibeDescQuietCompanion',
  'normal-buddy': 'capsuleVibeDescNormalBuddy',
  'chatty-clingy': 'capsuleVibeDescChattyClingy',
}

const TEACHING_STYLE_ITEMS: readonly { readonly style: CompanionTeachingStyle; readonly key: MemoryKey }[] = [
  { style: 'balanced', key: 'heroTeachingStyleBalanced' },
  { style: 'analogy-first', key: 'heroTeachingStyleAnalogy' },
  { style: 'hands-on-lab', key: 'heroTeachingStyleHandsOn' },
  { style: 'concise-direct', key: 'heroTeachingStyleConcise' },
]

const TEACHING_STYLE_DESC_KEYS: Readonly<Record<CompanionTeachingStyle, MemoryKey>> = {
  balanced: 'heroTeachingStyleDescBalanced',
  'analogy-first': 'heroTeachingStyleDescAnalogy',
  'hands-on-lab': 'heroTeachingStyleDescHandsOn',
  'concise-direct': 'heroTeachingStyleDescConcise',
}

const LEARNING_KIND_KEYS: Readonly<Record<CompanionLearningHighlight['kind'], MemoryKey>> = {
  aha: 'heroLearningKindAha',
  explored: 'heroLearningKindExplored',
  confused: 'heroLearningKindConfused',
}

const LEARNING_DRAFT_KEYS: Readonly<Record<CompanionLearningHighlight['kind'], MemoryKey>> = {
  aha: 'heroLearningDraftAha',
  explored: 'heroLearningDraftExplored',
  confused: 'heroLearningDraftConfused',
}

function vitalLevel(pct: number): 'low' | 'mid' | 'high' {
  if (pct <= 35) return 'low'
  if (pct >= 70) return 'high'
  return 'mid'
}

function renderActionGlyph(kind: BodyAction | 'diary' | 'dayplan'): React.JSX.Element {
  const path = kind === 'comfort'
    ? 'M12 19.5s-6.5-4.35-6.5-9A3.75 3.75 0 0 1 12 7.8a3.75 3.75 0 0 1 6.5 2.7c0 4.65-6.5 9-6.5 9z'
    : kind === 'annoy'
      ? 'M12 3l1.9 4.8L19 9.7l-4.1 3.1L16.3 18 12 15.1 7.7 18l1.4-5.2L5 9.7l5.1-1.9z'
      : kind === 'calm'
        ? 'M4 13c2.5-2.5 5.5-2.5 8 0s5.5 2.5 8 0M4 17c2.5-2.5 5.5-2.5 8 0s5.5 2.5 8 0'
        : kind === 'diary'
          ? 'M5 4.5A1.5 1.5 0 0 1 6.5 3h9.5l3 3v13.5A1.5 1.5 0 0 1 17.5 21h-11A1.5 1.5 0 0 1 5 19.5zM8.5 10h7M8.5 14h5'
          : 'M5 6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5zM8 3v3M16 3v3M5 9.5h14M9 13.5h2M13 13.5h2'
  return (
    <svg className={css.heroBtnIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

const STAGE_KEYS: Readonly<Record<CompanionRelationshipStageId, MemoryKey>> = {
  acquaintance: 'heroStageAcquaintance',
  warming: 'heroStageWarming',
  partner: 'heroStagePartner',
  tacit: 'heroStageTacit',
  soulmate: 'heroStageSoulmate',
}

const DIGEST_KIND_KEYS: Readonly<Record<CompanionPetDigestItem['kind'], MemoryKey>> = {
  habit: 'heroDigestHabit',
  topic: 'heroDigestTopic',
  promise: 'heroDigestPromise',
}

const BRIEFING_SOURCE_KEYS: Readonly<Record<CompanionDailyBriefingSource, MemoryKey>> = {
  'pet-todo': 'briefingSourceTodo',
  'companion-promise': 'briefingSourcePromise',
  'memory-promise': 'briefingSourceMemory',
}

const BRIEFING_CUE_KEYS: Readonly<Record<CompanionDailyBriefingCue, MemoryKey>> = {
  overdue: 'briefingCueOverdue',
  'due-soon': 'briefingCueDueSoon',
  'time-window': 'briefingCueToday',
  'return-greeting': 'briefingCueGentle',
  'idle-gentle': 'briefingCueGentle',
}

const DEFAULT_HERO_BUDGET: CompanionProactiveBudget = {
  enabled: true,
  vibePreset: 'normal-buddy',
  ambientSightEnabled: false,
  voiceEnabled: true,
  voiceHotkey: DEFAULT_VOICE_HOTKEY,
  dailyMaxTurns: 3,
  dailyMaxTokens: 1500,
}

function clampPercent(raw: number): number {
  if (!Number.isFinite(raw)) return 0
  return Math.round(Math.max(0, Math.min(100, raw)))
}

function stripSimulatedPrefix(raw: string): string {
  return raw.trim().replace(/^\[(?:模拟|Simulated)\]\s*/iu, '')
}

function localDay(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function deriveFallbackDigest(
  approved: readonly MemoryRecord[],
  recent: readonly RecentNote[],
  snapshot: CompanionLifeHeroSnapshot | null,
): readonly CompanionPetDigestItem[] {
  const out: CompanionPetDigestItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: CompanionPetDigestItem): void => {
    const clean = (item.summary || item.text).trim()
    if (clean.length === 0 || seen.has(clean) || out.length >= 3) return
    if (needsSensitiveConfirmation(clean)) return
    seen.add(clean)
    out.push({ ...item, summary: clean })
  }

  for (const promise of snapshot?.ambientNow.duePromises ?? []) {
    pushUnique({
      id: `promise-${promise.id}`,
      kind: 'promise',
      category: 'shared_experience',
      text: promise.text,
      summary: promise.text,
      updatedAt: promise.targetDate,
    })
  }
  for (const note of recent) {
    pushUnique({
      id: `recent-${note.id}`,
      kind: 'topic',
      category: 'cue',
      text: note.text,
      summary: note.text,
      updatedAt: note.at,
    })
  }
  for (const record of approved) {
    if (record.scope.kind !== 'global' || record.status !== 'active') continue
    pushUnique({
      id: record.id,
      kind: record.category === 'shared_experience' ? 'topic' : 'habit',
      category: record.category,
      text: record.text,
      summary: record.text,
      updatedAt: record.lastUsedAt,
    })
  }
  return out
}

/** Props accepted by the first-screen {@link CompanionLifeHero} dashboard. */
export interface CompanionLifeHeroProps {
  readonly t: TranslateNS<typeof NS>
  readonly persona?: PersonaRecord | undefined
  readonly current?: CompanionSnapshot | undefined
  readonly approvedMemories?: readonly MemoryRecord[] | undefined
  readonly recentNotes?: readonly RecentNote[] | undefined
  readonly petDigest?: readonly CompanionPetDigestItem[] | undefined
  readonly dailyBriefing?: readonly CompanionDailyBriefingItem[] | undefined
  readonly cueStatus?: MemoryDigestCueInfo | undefined
  readonly initialSnapshot?: CompanionLifeHeroSnapshot | undefined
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
  onOpenTodos,
  onOpenMemory,
}: CompanionLifeHeroProps): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<CompanionLifeHeroSnapshot | null>(initialSnapshot ?? null)
  const [budget, setBudget] = useState<CompanionProactiveBudget>(() => ({
    ...DEFAULT_HERO_BUDGET,
    ...(initialSnapshot?.vibePreset !== undefined
      ? { vibePreset: initialSnapshot.vibePreset }
      : (current?.silent ?? persona?.silent) === true
        ? { vibePreset: 'focus-silent' as const }
        : {}),
  }))
  const hasAutoScheduler = actions?.configureAutoSchedule !== undefined
  const [autoScheduleOn, setAutoScheduleOn] = useState<boolean>(
    initialSnapshot?.autoScheduleEnabled === true,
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
  const [heroMoodOverride, setHeroMoodOverride] = useState<string | null>(null)
  const [completedPromiseIds, setCompletedPromiseIds] = useState<readonly string[]>([])
  const [changeTick, setChangeTick] = useState(0)
  const mountedRef = useRef(true)
  const unmountControllerRef = useRef<AbortController | null>(null)
  const pendingOpRef = useRef(false)
  const mutationSeqRef = useRef(0)
  const budgetHydratedRef = useRef(false)
  const lastHotkeyRef = useRef(DEFAULT_VOICE_HOTKEY)
  const vibeRefs = useRef<(HTMLButtonElement | null)[]>([])
  const teachingRefs = useRef<(HTMLButtonElement | null)[]>([])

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
      setAutoScheduleOn(initialSnapshot.autoScheduleEnabled)
      if (initialSnapshot.teachingStyle !== undefined) {
        setTeachingStyle(initialSnapshot.teachingStyle)
      }
      if (!budgetHydratedRef.current && actions?.getProactiveBudget === undefined) {
        setBudget(prev => ({ ...prev, vibePreset: initialSnapshot.vibePreset }))
      }
    }
  }, [initialSnapshot, actions?.getProactiveBudget])

  useEffect(() => {
    if (externalCueStatus !== undefined) setCueState(externalCueStatus)
  }, [externalCueStatus])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStyleChanged = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail
      const next = detail !== null && typeof detail === 'object' && 'style' in detail
        ? Reflect.get(detail, 'style')
        : undefined
      if (!isCompanionTeachingStyle(next)) return
      setTeachingStyle(next)
      setSnapshot(prev => (prev === null ? null : {
        ...prev,
        teachingStyle: next,
      }))
    }
    window.addEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    return () => {
      window.removeEventListener(COMPANION_TEACHING_STYLE_CHANGED_EVENT, onStyleChanged)
    }
  }, [])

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

    if (actions?.getLifeHeroSnapshot !== undefined) {
      const readHero = actions.getLifeHeroSnapshot
      void readHero(sig, activeSessionId)
        .then((nextHero) => {
          if (sig.aborted || !mountedRef.current || mutationSeqRef.current !== seqAtStart) return
          setSnapshot(nextHero)
          setAutoScheduleOn(nextHero.autoScheduleEnabled)
          if (nextHero.teachingStyle !== undefined) {
            setTeachingStyle(nextHero.teachingStyle)
          }
          if (!budgetHydratedRef.current && actions.getProactiveBudget === undefined) {
            setBudget(prev => ({
              ...prev,
              vibePreset: nextHero.vibePreset,
            }))
          }
        })
        .catch((err: unknown) => {
          // Optional hero snapshot degrades gracefully to persona/current props in partial or mock setups.
          void err
        })
    }

    if (actions?.getProactiveBudget !== undefined) {
      const readBudget = actions.getProactiveBudget
      void readBudget(sig, activeSessionId)
        .then((patch) => {
          if (sig.aborted || !mountedRef.current || mutationSeqRef.current !== seqAtStart) return
          budgetHydratedRef.current = true
          if (typeof patch.voiceHotkey === 'string' && patch.voiceHotkey.trim().length > 0) {
            lastHotkeyRef.current = patch.voiceHotkey.trim()
          }
          const externalSilent = Boolean(current?.silent ?? persona?.silent)
          setBudget(prev => ({
            ...prev,
            ...patch,
            ...(externalSilent && patch.vibePreset === undefined ? { vibePreset: 'focus-silent' as const } : {}),
          }))
        })
        .catch((err: unknown) => {
          // Optional proactive budget degrades cleanly when pet services are offline.
          void err
        })
    }

    if (actions?.getCueStatus !== undefined) {
      const readCue = actions.getCueStatus
      void readCue(activeSessionId, sig)
        .then((status) => {
          if (!sig.aborted && mountedRef.current) setCueState(status)
        })
        .catch((err: unknown) => {
          // Optional cue counter is skipped when unsupported by mock hosts.
          void err
        })
    }

    if (actions?.getPetDigest !== undefined) {
      const readDigest = actions.getPetDigest
      void readDigest(sig, activeSessionId)
        .then((items) => {
          if (!sig.aborted && mountedRef.current) setRemoteDigest(items)
        })
        .catch((err: unknown) => {
          // Falls back to local non-sensitive memory overview items on error.
          void err
        })
    }

    if (actions?.getDailyBriefing !== undefined) {
      const readBriefing = actions.getDailyBriefing
      void readBriefing(sig, activeSessionId)
        .then((items) => {
          if (!sig.aborted && mountedRef.current) {
            setRemoteBriefing(items)
            setCompletedBriefingIds(prev => prev.filter(id => items.some(entry => entry.id === id)))
          }
        })
        .catch((err: unknown) => {
          // Optional daily briefing degrades gracefully when pet/companion remotes are absent.
          void err
        })
    }

    return () => {
      fetchController.abort()
    }
  }, [actions, activeSessionId, refreshToken, changeTick])

  const runHeroOp = async (work: (signal: AbortSignal) => Promise<void>, isConsolidate = false): Promise<void> => {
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
    } catch (err) {
      if (isMounted() && !isOpAborted()) {
        setErrorNotice(formatFriendlyMemoryError(err, t('digestActionFailed')))
      }
    } finally {
      pendingOpRef.current = false
      if (isMounted()) {
        setBusy(false)
        if (isConsolidate) setConsolidating(false)
      }
    }
  }

  const selectVibe = (preset: CompanionVibePreset): void => {
    void runHeroOp(async (signal) => {
      let nextPatch: Partial<CompanionProactiveBudget> | void
      if (actions?.setProactiveBudget !== undefined) {
        nextPatch = await actions.setProactiveBudget({ vibePreset: preset }, signal)
      } else if (actions?.setVibePreset !== undefined) {
        await actions.setVibePreset(preset, signal)
      } else if (actions?.setSilent !== undefined && (preset === 'focus-silent' || budget.vibePreset === 'focus-silent')) {
        await actions.setSilent(preset === 'focus-silent', signal)
      }
      if (!mountedRef.current || signal.aborted) return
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
  }

  const selectTeachingStyle = (nextStyle: CompanionTeachingStyle): void => {
    void runHeroOp(async (signal) => {
      if (actions?.setTeachingStyle !== undefined) {
        await actions.setTeachingStyle(nextStyle, signal)
      }
      if (!mountedRef.current || signal.aborted) return
      setTeachingStyle(nextStyle)
      setSnapshot(prev => (prev === null ? null : {
        ...prev,
        teachingStyle: nextStyle,
      }))
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(COMPANION_TEACHING_STYLE_CHANGED_EVENT, {
          detail: { style: nextStyle },
        }))
      }
      onDataMutated?.()
    })
  }

  const toggleProactive = (): void => {
    if (effectiveSilent) return
    const nextEnabled = !budget.enabled
    void runHeroOp(async (signal) => {
      const nextPatch = actions?.setProactiveBudget !== undefined
        ? await actions.setProactiveBudget({ enabled: nextEnabled, vibePreset: budget.vibePreset }, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      budgetHydratedRef.current = true
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        enabled: nextPatch?.enabled ?? nextEnabled,
      }))
      onDataMutated?.()
    })
  }

  const toggleVoiceEnabled = (): void => {
    if (effectiveSilent) return
    const nextVoice = !(budget.voiceEnabled ?? true)
    void runHeroOp(async (signal) => {
      const nextPatch = actions?.setProactiveBudget !== undefined
        ? await actions.setProactiveBudget({ voiceEnabled: nextVoice }, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      budgetHydratedRef.current = true
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        voiceEnabled: nextPatch?.voiceEnabled ?? nextVoice,
      }))
      onDataMutated?.()
    })
  }

  const resolvedHotkey = budget.voiceHotkey === undefined ? DEFAULT_VOICE_HOTKEY : budget.voiceHotkey
  const hotkeyEnabled = resolvedHotkey.trim().length > 0
  const displayHotkey = hotkeyEnabled ? resolvedHotkey.trim() : lastHotkeyRef.current

  const toggleVoiceHotkey = (): void => {
    const nextHotkey = hotkeyEnabled ? '' : lastHotkeyRef.current
    void runHeroOp(async (signal) => {
      const nextPatch = actions?.setProactiveBudget !== undefined
        ? await actions.setProactiveBudget({ voiceHotkey: nextHotkey }, signal)
        : undefined
      if (!mountedRef.current || signal.aborted) return
      budgetHydratedRef.current = true
      setBudget(prev => ({
        ...prev,
        ...(nextPatch ?? {}),
        voiceHotkey: nextPatch?.voiceHotkey ?? nextHotkey,
      }))
      onDataMutated?.()
    })
  }

  const toggleAutoDream = (): void => {
    const configure = actions?.configureAutoSchedule
    if (!hasAutoScheduler || configure === undefined) return
    const nextEnabled = !autoScheduleOn
    void runHeroOp(async (signal) => {
      const saved = await configure(
        nextEnabled,
        nextEnabled ? (activeSessionId ?? null) : null,
        signal,
      )
      if (!mountedRef.current || signal.aborted) return
      setAutoScheduleOn(saved.autoScheduleEnabled)
      onDataMutated?.()
    })
  }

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
          } catch {
            // 跳过整理时保留当前真实线索计数，不被刷新失败清零。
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

  const triggerBodyAction = (action: BodyAction): void => {
    const actBody = actions?.actBody
    if (actBody === undefined) return
    void runHeroOp(async (signal) => {
      setActiveBodyAction(action)
      try {
        const raw: unknown = await actBody(action, localDay(), signal)
        if (!mountedRef.current || signal.aborted) return
        const outcome = parseBodyActionOutcome(raw)
        setBodyFeedback(outcome === undefined ? { kind: 'void', action } : { kind: 'outcome', outcome })
        if (outcome !== undefined && outcome.moodLabelAfter.trim().length > 0) {
          setHeroMoodOverride(outcome.moodLabelAfter.trim())
        }
        onDataMutated?.()
      } catch (err) {
        if (mountedRef.current) setActiveBodyAction(null)
        throw err
      }
    })
  }

  const triggerQuickTask = (kind: 'diary' | 'dayplan'): void => {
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
        onDataMutated?.()
      } finally {
        if (mountedRef.current) setQuickTaskBusyKind(null)
      }
    })
  }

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

  const jumpForBriefingItem = (item: CompanionDailyBriefingItem): { readonly label: string; readonly onClick: () => void } | undefined => {
    if (item.source === 'pet-todo' && onOpenTodos !== undefined) {
      return { label: t('briefingOpenTodos'), onClick: onOpenTodos }
    }
    if (item.source === 'companion-promise') {
      if (onOpenLifestyle !== undefined) return { label: t('briefingOpenLifestyle'), onClick: onOpenLifestyle }
      if (onOpenTodos !== undefined) return { label: t('briefingOpenTodos'), onClick: onOpenTodos }
    }
    if (item.source === 'memory-promise' && onOpenMemory !== undefined) {
      return { label: t('briefingOpenMemory'), onClick: onOpenMemory }
    }
    return undefined
  }

  const companionNameVal = (snapshot?.name ?? persona?.name ?? '').trim() || t('capsuleCompanionDefault')
  const isFocusSilent = budget.vibePreset === 'focus-silent'
  const effectiveSilent = Boolean(snapshot?.silent ?? current?.silent ?? persona?.silent) || isFocusSilent
  const baseRawMood = (snapshot?.moodLabel ?? (current?.moodEnabled === false ? '' : current?.mood.label) ?? '').trim()
  useEffect(() => {
    setHeroMoodOverride(null)
  }, [baseRawMood, refreshToken])
  const rawMood = heroMoodOverride ?? baseRawMood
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
  const cleanAmbientSummary = stripSimulatedPrefix(ambientNow?.summary ?? '')
  const ambientLine = cleanAmbientSummary || t('heroAmbientFallback')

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

  const statusLine = [
    ambientLine,
    activePetMoment === undefined ? undefined : stripSimulatedPrefix(activePetMoment.summary),
    moodVal,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(' · ')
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
  const effectiveAutoScheduleOn = hasAutoScheduler && autoScheduleOn
  const canConsolidate = !busy && activeSessionId !== undefined && actions?.consolidateNow !== undefined
  const displayVibePreset: CompanionVibePreset = effectiveSilent ? 'focus-silent' : budget.vibePreset
  const proactiveChecked = !effectiveSilent && budget.enabled
  const voiceChecked = !effectiveSilent && (budget.voiceEnabled ?? true)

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
    const draft = buildLearningResumeDraft(item)
    const result = actions.prefillSessionDraft(targetSessionId, draft)
    const applyNotice = (applied: boolean): void => {
      if (!mountedRef.current) return
      setLearningResumeNotice(applied
        ? t('heroLearningResumedHint', { topic: item.topic })
        : t('heroLearningResumeUnavailable'))
    }
    if (typeof result === 'boolean') {
      applyNotice(result)
      return
    }
    void Promise.resolve(result)
      .then(applyNotice)
      .catch(() => { applyNotice(false) })
  }

  return (
    <section className={css.lifeHero} aria-label={t('heroDashboardTitle')} data-avenlo-life-hero="">
      <div className={css.today}>
        <header className={css.identityHeader}>
          <div className={css.identityPrimary}>
            <div className={css.nameRow}>
              <h2 className={css.companionHeading}>{companionNameVal}</h2>
              <span className={css.identityMeta} data-stage={stageId}>{identityMeta}</span>
            </div>
            <p
              className={`${css.statusLine} ${lifeCss[emotionTone(rawMood).mood]}`}
              data-has-moment={activePetMoment !== undefined ? 'true' : undefined}
              data-state={effectiveSilent ? 'silent' : 'alive'}
            >
              {statusLine}
            </p>
            {(actions?.actBody !== undefined || actions?.generateSilently !== undefined) && (
              <div className={css.heroActionBar}>
                {actions.actBody !== undefined && (
                  <div className={css.heroBodyActions}>
                    <fieldset className={css.heroActionButtons} aria-label={t('lifeBodyActions')}>
                      {([
                        ['comfort', 'lifeComfort'],
                        ['annoy', 'lifeAnnoy'],
                        ['calm', 'lifeCalm'],
                      ] as const).map(([action, labelKey]) => (
                        <button
                          key={action}
                          type="button"
                          className={css.heroActionBtn}
                          data-primary={action === 'comfort' ? 'true' : undefined}
                          data-active={activeBodyAction === action ? 'true' : undefined}
                          disabled={busy}
                          onClick={() => { triggerBodyAction(action) }}
                        >
                          {renderActionGlyph(action)}
                          {t(labelKey)}
                        </button>
                      ))}
                    </fieldset>
                    <BodyActionFeedback feedback={bodyFeedback} t={t} className={css.heroActionFeedback} />
                  </div>
                )}
                {actions.generateSilently !== undefined && (
                  <div className={css.heroQuickTasks}>
                    <button
                      type="button"
                      className={css.heroQuickActionBtn}
                      disabled={busy}
                      onClick={() => { triggerQuickTask('diary') }}
                    >
                      {renderActionGlyph('diary')}
                      {t(quickTaskBusyKind === 'diary' ? 'heroWriteDiaryBusy' : 'heroWriteDiaryBtn')}
                    </button>
                    <button
                      type="button"
                      className={css.heroQuickActionBtn}
                      disabled={busy}
                      onClick={() => { triggerQuickTask('dayplan') }}
                    >
                      {renderActionGlyph('dayplan')}
                      {t(quickTaskBusyKind === 'dayplan' ? 'heroPlanTodayBusy' : 'heroPlanTodayBtn')}
                    </button>
                    {quickTaskDoneKind !== null && quickTaskNotice !== null && (
                      <span className={css.consolidateNote} role="status">
                        {quickTaskNotice}
                        {onOpenLifestyle !== undefined && (
                          <button type="button" className={css.heroInlineLinkBtn} onClick={onOpenLifestyle}>
                            {t('heroViewLifestyle')}
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </header>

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
                        {completable ? (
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
                        ) : (
                          <span className={css.briefingBullet} aria-hidden="true" />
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

      <div className={css.details}>
        <div className={css.growthDetails} data-avenlo-growth-details="">
          <AnimatedDisclosure
            label={t('heroGrowthProgressSummary')}
            summaryClassName={css.growthSummary ?? ''}
            contentClassName={css.growthBody ?? ''}
          >
            <div className={css.vitalsCompact}>
              {([
                ['satiety', 'heroVitalSatiety', satietyPct],
                ['hydration', 'heroVitalHydration', hydrationPct],
                ['energy', 'heroVitalEnergy', energyPct],
              ] as const).map(([vitalId, vitalKey, pct]) => {
                const vitalName = t(vitalKey)
                return (
                  <div key={vitalId} className={css.vitalRow} data-vital={vitalId}
                    data-level={vitalLevel(pct)} data-tone={physicalVitalTone(pct)}>
                    <span className={css.vitalLabel}>{vitalName}</span>
                    <span className={css.vitalTrack}>
                      <meter
                        className={css.srMeter}
                        min={0}
                        max={100}
                        value={pct}
                        aria-label={vitalName}
                        aria-valuenow={pct}
                      />
                      <span
                        className={css.vitalFill}
                        style={{ transform: `scaleX(${pct / 100})` }}
                        aria-hidden="true"
                      />
                    </span>
                    <span className={css.vitalPct}>{pct}%</span>
                  </div>
                )
              })}
            </div>

            {visibleRhythm.length > 0 && (
              <div className={css.rhythmStrip} data-avenlo-rhythm-strip="">
                <div className={css.rhythmHeader}>
                  <span className={css.rhythmHeading}>{t('heroRhythmHeading')}</span>
                  {onOpenLifestyle !== undefined && (
                    <button type="button" className={css.heroInlineLinkBtn} onClick={onOpenLifestyle}>
                      {t('heroRhythmOpenSchedule')}
                    </button>
                  )}
                </div>
                <ul className={css.rhythmList}>
                  {visibleRhythm.map((slot, index) => (
                    <li
                      key={`${slot.start}-${slot.end}-${String(index)}`}
                      className={css.rhythmSlot}
                      data-active={slot.active ? 'true' : 'false'}
                      data-kind={slot.kind}
                      title={slot.location ? `${slot.start}–${slot.end} · ${slot.location}` : `${slot.start}–${slot.end}`}
                    >
                      <span className={css.rhythmTime}>{slot.start}</span>
                      <span>{slot.cleanTitle}</span>
                      {slot.active && <span className={css.rhythmNowTag}>{t('heroRhythmNow')}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className={css.arcBox}>
              <div className={css.arcMeta}>
                <span>
                  {nextStageName !== undefined && nextStageName.length > 0
                    ? t('heroStageNext', { next: nextStageName, percent: progressPct })
                    : t('heroStageMax', { percent: progressPct })}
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
                    <span aria-hidden="true">{milestone.achieved ? '✓' : '·'}</span>
                    <span>{milestone.title}</span>
                  </li>
                ))}
              </ul>
            )}
          </AnimatedDisclosure>
        </div>

        <AnimatedDisclosure label={t('heroUpdates')} summaryClassName={css.growthSummary ?? ''}>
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
                {(snapshot?.recentLearningHighlights ?? []).map((item) => {
                  const targetSessionId = resolveLearningTargetSession(item)
                  const canResumeItem = targetSessionId !== undefined && actions?.prefillSessionDraft !== undefined
                  return (
                    <li key={`${item.topic}-${String(item.at)}`} className={css.learningHighlightItem}>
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

        <AnimatedDisclosure label={t('heroPreferences')} summaryClassName={css.growthSummary ?? ''}>
          <section className={css.settingList} aria-label={t('heroControlStripAria')}>
            <div className={css.settingRow}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>{t('heroVibeLabel')}</span>
                <small className={css.vibeHint} data-avenlo-vibe-desc="">{t(VIBE_DESC_KEYS[displayVibePreset])}</small>
              </div>
              <fieldset
                className={css.vibeGroup}
                aria-label={t('capsuleVibeGroup')}
              >
                {VIBE_ITEMS.map((option, index) => {
                  const selected = displayVibePreset === option.preset
                  return (
                    <button
                      key={option.preset}
                      ref={(node) => { vibeRefs.current[index] = node }}
                      type="button"
                      className={css.vibeOption}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => { selectVibe(option.preset) }}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                        event.preventDefault()
                        const step = event.key === 'ArrowRight' ? 1 : -1
                        const nextIdx = (index + step + VIBE_ITEMS.length) % VIBE_ITEMS.length
                        vibeRefs.current[nextIdx]?.focus()
                      }}
                    >
                      {t(option.key)}
                    </button>
                  )
                })}
              </fieldset>
            </div>

            <div className={css.settingRow}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>{t('heroTeachingStyleLabel')}</span>
                <small className={css.vibeHint} data-avenlo-teaching-desc="">{t(TEACHING_STYLE_DESC_KEYS[teachingStyle])}</small>
              </div>
              <fieldset
                className={css.vibeGroup}
                aria-label={t('heroTeachingStyleGroup')}
                data-avenlo-teaching-style-group=""
              >
                {TEACHING_STYLE_ITEMS.map((option, index) => {
                  const selected = teachingStyle === option.style
                  return (
                    <button
                      key={option.style}
                      ref={(node) => { teachingRefs.current[index] = node }}
                      type="button"
                      className={css.vibeOption}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => { selectTeachingStyle(option.style) }}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                        event.preventDefault()
                        const step = event.key === 'ArrowRight' ? 1 : -1
                        const nextIdx = (index + step + TEACHING_STYLE_ITEMS.length) % TEACHING_STYLE_ITEMS.length
                        teachingRefs.current[nextIdx]?.focus()
                      }}
                    >
                      {t(option.key)}
                    </button>
                  )
                })}
              </fieldset>
            </div>

            <div className={css.settingRowToggle}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>
                  {t('capsuleProactiveToggle')}
                </span>
                <small className={css.settingSub}>{t('capsuleProactiveHint')}</small>
              </div>
              <Switch
                label={t('capsuleProactiveToggle')}
                checked={proactiveChecked}
                disabled={busy || effectiveSilent}
                onChange={toggleProactive}
              />
            </div>

            <div className={css.settingRowToggle}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>
                  {t('capsuleVoiceToggle')}
                </span>
                <small className={css.settingSub}>{t('capsuleVoiceHint')}</small>
              </div>
              <Switch
                label={t('capsuleVoiceToggle')}
                checked={voiceChecked}
                disabled={busy || effectiveSilent}
                onChange={toggleVoiceEnabled}
              />
            </div>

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

            <div className={css.settingRowToggle}>
              <div className={css.settingCopy}>
                <span className={css.settingName}>
                  {t(hasAutoScheduler ? 'heroAutoDreamToggle' : 'heroAutoDreamUnavailableTitle')}
                </span>
                <small className={css.settingSub}>
                  {!hasAutoScheduler
                    ? t('heroAutoDreamUnavailableHint')
                    : effectiveAutoScheduleOn
                      ? t('heroAutoDreamHint', { hour: diaryHour })
                      : t('heroAutoDreamOffHint')}
                </small>
              </div>
              <Switch
                label={t(hasAutoScheduler ? 'heroAutoDreamToggle' : 'heroAutoDreamUnavailableTitle')}
                checked={effectiveAutoScheduleOn}
                disabled={busy || !hasAutoScheduler}
                title={!hasAutoScheduler ? t('heroAutoDreamUnavailableHint') : undefined}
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
